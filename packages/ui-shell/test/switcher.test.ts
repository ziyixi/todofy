// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { APPS, GROUPS, appName, mountAppSwitcher } from '../src/index.ts';
import { switcherRows } from '../src/suite.ts';

function setup(current = 'watch', extra = undefined as Parameters<typeof mountAppSwitcher>[1]['extra']) {
  const slot = document.createElement('div');
  document.body.append(slot);
  const unmount = mountAppSwitcher(slot, extra === undefined ? { current } : { current, extra });
  const button = slot.querySelector<HTMLButtonElement>('.pc-switcher-button');
  const menu = slot.querySelector<HTMLElement>('.pc-switcher-menu');
  if (button === null || menu === null) throw new Error('switcher not rendered');
  return { slot, unmount, button, menu, links: () => [...menu.querySelectorAll('a')] };
}

function key(target: Element, name: string) {
  target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
}

afterEach(() => {
  document.body.replaceChildren();
  document.head.replaceChildren();
  localStorage.clear();
});

describe('app switcher', () => {
  it('names the current app on a closed button that controls the list', () => {
    const { button, menu } = setup('links');
    expect(button.textContent).toBe('短链接');
    expect(button.getAttribute('aria-label')).toBe('短链接，切换应用');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(button.getAttribute('aria-controls')).toBe(menu.id);
    expect(menu.hidden).toBe(true);
    expect(button.querySelector('.pc-chip')?.className).toBe('pc-chip pc-hue-slate');
  });

  it('lists the suites and the apps outside them by group, and marks only the one this page is in', () => {
    const { button, menu, links } = setup('fleet');
    const rows = switcherRows(APPS, location);
    const headings = [...menu.querySelectorAll('h2')].map((heading) => heading.textContent);
    expect(headings).toEqual(
      GROUPS.filter((group) => rows.some((row) => row.group === group.id)).map((group) => group.name),
    );
    expect(links().map((link) => [link.textContent, link.getAttribute('href')])).toEqual(
      rows.map((row) => [row.name, row.href]),
    );
    const current = links().filter((link) => link.getAttribute('aria-current') === 'page');
    expect(current.map((link) => link.textContent)).toEqual(['个人控制台']);
    expect(button.textContent).toBe('个人控制台');
  });

  it('opens on click with focus on the current app, and closes on a second click', () => {
    const { button, menu, links } = setup('recall');
    button.click();
    expect(menu.hidden).toBe(false);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(links().find((link) => link.textContent === '阅读'));
    button.click();
    expect(menu.hidden).toBe(true);
  });

  it('moves with the arrows, wraps, and closes on Escape with focus back on the button', () => {
    const { button, menu, links } = setup('home');
    button.focus();
    key(button, 'ArrowUp');
    expect(document.activeElement).toBe(links().at(-1));
    key(menu, 'ArrowDown');
    expect(document.activeElement).toBe(links()[0]);
    key(menu, 'End');
    expect(document.activeElement).toBe(links().at(-1));
    key(menu, 'Escape');
    expect(menu.hidden).toBe(true);
    expect(document.activeElement).toBe(button);
  });

  it('closes when a pointer goes down outside it', () => {
    const { button, menu } = setup();
    button.click();
    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    expect(menu.hidden).toBe(true);
  });

  it('stays open on focusout with null relatedTarget (touch/Safari tap on a link) and closes when focus moves outside', () => {
    const { button, menu, links } = setup('home');
    const outside = document.createElement('button');
    document.body.append(outside);
    button.click();
    expect(menu.hidden).toBe(false);
    // Touch/Safari taps on an <a> blur the currently focused link with relatedTarget === null before click fires.
    links()[0]?.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
    expect(menu.hidden).toBe(false);
    // Keyboard Tab out to an element outside the switcher still closes the menu.
    links()[0]?.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: outside }));
    expect(menu.hidden).toBe(true);
  });

  it('adds a private app to its group and can name it current', () => {
    const extra = [
      {
        id: 'private',
        name: '私有应用',
        group: 'research',
        icon: 'chart-candlestick',
        hue: 'violet',
        host: 'private',
        path: '/',
      },
    ] as const;
    const { button, menu } = setup('private', extra);
    expect(button.textContent).toBe('私有应用');
    expect([...menu.querySelectorAll('h2')].map((heading) => heading.textContent)).toContain('研究');
    expect(appName('private', extra)).toBe('私有应用');
  });

  it('lists the private rows its page was given in their group and order, and can name one current', () => {
    const rows = [
      {
        id: 'second',
        name: '第二',
        group: 'research',
        icon: 'link',
        hue: 'violet',
        host: 'second',
        path: '/',
        order: 2,
      },
      {
        id: 'first',
        name: '第一',
        group: 'research',
        icon: 'database',
        hue: 'teal',
        host: 'first',
        path: '/x/',
        order: 1,
      },
    ];
    const meta = document.createElement('meta');
    meta.name = 'pc-shell-apps';
    meta.content = JSON.stringify(rows);
    document.head.append(meta);
    const { button, menu, links } = setup('first');
    expect(button.textContent).toBe('第一');
    expect([...menu.querySelectorAll('h2')].map((heading) => heading.textContent)).toContain('研究');
    const research = [...menu.querySelectorAll('section')].find((section) => section.textContent?.startsWith('研究'));
    expect([...(research?.querySelectorAll('a') ?? [])].map((link) => link.textContent)).toEqual(['第一', '第二']);
    expect(links().map((link) => link.getAttribute('href'))).toContain('https://first.localhost/x/');
    // A page that mounts later in the same app without the meta still lists them (its earlier load kept them).
    meta.remove();
    document.body.replaceChildren();
    expect(
      setup('watch')
        .links()
        .map((link) => link.textContent),
    ).toContain('第二');
  });

  it('refuses an unknown app and removes itself on unmount', () => {
    const slot = document.createElement('div');
    expect(() => mountAppSwitcher(slot, { current: 'nope' })).toThrow(/unknown app/);
    const { slot: mounted, unmount } = setup();
    unmount();
    expect(mounted.children.length).toBe(0);
  });
});
