// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { APPS, appName, mountAppSwitcher } from '../src/index.ts';
import { switcherRows } from '../src/suite.ts';

function setup(current = 'watch', extra = undefined as Parameters<typeof mountAppSwitcher>[1]['extra']) {
  const slot = document.createElement('div');
  document.body.append(slot);
  const unmount = mountAppSwitcher(slot, extra === undefined ? { current } : { current, extra });
  const button = slot.querySelector<HTMLButtonElement>('.pc-switcher-button');
  const menu = slot.querySelector<HTMLElement>('.pc-switcher-menu');
  if (button === null || menu === null) throw new Error('switcher not rendered');
  const links = () => [...menu.querySelectorAll('a')];
  /** The names of the rows, and of the words under them. */
  const parts = () =>
    [...menu.querySelectorAll('ul')].map((list) => [...list.children].map((each) => each.textContent));
  return { slot, unmount, button, menu, links, parts };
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

  it('lists the suites and the apps opened every day as rows, the rest as words under them, and marks this page’s', () => {
    const { button, menu, links, parts } = setup('fleet');
    const rows = switcherRows(APPS, location);
    expect(parts()).toEqual(
      [false, true].map((more) => rows.filter((row) => row.more === more).map((row) => row.name)),
    );
    expect(links().map((link) => link.getAttribute('href'))).toEqual(
      [false, true].flatMap((more) => rows.filter((row) => row.more === more).map((row) => row.href)),
    );
    const current = links().filter((link) => link.getAttribute('aria-current') === 'page');
    expect(current.map((link) => link.textContent)).toEqual(['个人控制台']);
    expect(button.textContent).toBe('个人控制台');
    // Only a row has its app's mark; the words under them have a name of their own for a screen reader.
    expect(menu.querySelectorAll('.pc-chip')).toHaveLength(rows.filter((row) => !row.more).length);
    expect(menu.querySelector('.pc-switcher-more')?.getAttribute('aria-label')).toBe('更多');
  });

  it('marks an app of the second part on its own page', () => {
    const { button, menu } = setup('ui');
    expect(button.textContent).toBe('组件库');
    expect(menu.querySelector('[aria-current]')?.textContent).toBe('组件库');
    expect(menu.querySelector('[aria-current]')?.closest('ul')?.className).toBe('pc-switcher-more');
  });

  it('opens the public site in a new tab, since nothing there leads back, and every app in this one', () => {
    const { links } = setup();
    const outside = links().filter((link) => link.target !== '');
    expect(outside.map((link) => [link.textContent, link.target, link.rel, link.getAttribute('aria-label')])).toEqual([
      ['个人网站', '_blank', 'noopener', '个人网站（新标签页）'],
    ]);
  });

  it('closes once a link was followed: this page may stay, under a new tab or for its own app', () => {
    const { button, menu, links } = setup();
    button.click();
    const outside = links().find((link) => link.target === '_blank');
    outside?.addEventListener('click', (event) => event.preventDefault());
    outside?.querySelector('span')?.click();
    expect(menu.hidden).toBe(true);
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

  it('adds a private app among the rows, in its group, and can name it current', () => {
    const extra = [
      {
        id: 'private',
        name: '私有应用',
        group: 'money',
        icon: 'chart-candlestick',
        hue: 'violet',
        host: 'private',
        path: '/',
      },
    ] as const;
    const { button, parts } = setup('private', extra);
    expect(button.textContent).toBe('私有应用');
    expect(parts()[0]).toEqual(['任务', '邮件', '阅读', '钱的流向', '私有应用', '个人控制台']);
    expect(appName('private', extra)).toBe('私有应用');
  });

  it('lists the private rows its page was given in their group and order, and can name one current', () => {
    const rows = [
      {
        id: 'second',
        name: '第二',
        group: 'money',
        icon: 'link',
        hue: 'violet',
        host: 'second',
        path: '/',
        order: 2,
      },
      {
        id: 'first',
        name: '第一',
        group: 'money',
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
    const { button, links, parts } = setup('first');
    expect(button.textContent).toBe('第一');
    expect(parts()[0]).toEqual(['任务', '邮件', '阅读', '第一', '钱的流向', '第二', '个人控制台']);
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
