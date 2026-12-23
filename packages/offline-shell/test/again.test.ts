// @vitest-environment jsdom
/** What the page runs first, as a build writes it. The errors a browser makes are made by hand: jsdom loads no files. */
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const code = stripTypeScriptTypes(readFileSync(join(import.meta.dirname, '../src/again.ts'), 'utf8'));
const NOTE = 'page-again';
const reload = vi.fn();

/** Runs the script as a page load does: plain, before the page's own files. */
function open(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = sessionStorage): void {
  // eslint-disable-next-line @typescript-eslint/no-implied-eval -- it is written to be a plain script
  const run = new Function('location', 'sessionStorage', code) as (...scope: unknown[]) => void;
  run({ href: 'https://app.test/day/3?q=1#part', reload }, storage);
}

/** A file did not come: its element says so, and only to who listens on the way down. */
function fails(selector: string): void {
  document.querySelector(selector)?.dispatchEvent(new Event('error'));
}

/** The browser is done with the page's files, whether they came or not. */
function done(): void {
  window.dispatchEvent(new Event('load'));
}

const text = () => document.body.textContent;

beforeEach(() => {
  vi.useFakeTimers();
  const script = document.createElement('script');
  script.setAttribute('type', 'module');
  script.setAttribute('src', '/assets/index-1.js');
  const links = ['stylesheet', 'icon'].map((rel) => {
    const link = document.createElement('link');
    link.setAttribute('rel', rel);
    link.setAttribute('href', `/assets/${rel}`);
    return link;
  });
  document.head.replaceChildren(script, ...links);
});

afterEach(() => {
  done();
  vi.useRealTimers();
  reload.mockReset();
  sessionStorage.clear();
  document.body.replaceChildren();
});

it.each(['script', 'link[rel="stylesheet"]'])('loads the page again, once, when its %s did not come', (selector) => {
  open();
  fails(selector);
  // Another file that fails with it is the same failure.
  fails('script');
  done();
  expect(text()).toContain('正在重新打开');
  expect(reload).not.toHaveBeenCalled();
  vi.runAllTimers();
  expect(reload).toHaveBeenCalledTimes(1);
  expect(sessionStorage.getItem(NOTE)).not.toBeNull();
});

it('does not go on by itself when that did not help, and offers another try', () => {
  sessionStorage.setItem(NOTE, '1');
  open();
  fails('script');
  done();
  vi.runAllTimers();
  expect(reload).not.toHaveBeenCalled();
  expect(text()).toContain('再试一次');
  // Which the network answers, whatever the device keeps.
  expect(document.querySelector('a')?.href).toMatch(/^https:\/\/app\.test\/day\/3\?q=1&login=\d+#part$/);
  // Nor after that try.
  expect(sessionStorage.getItem(NOTE)).toBe('1');
});

it('leaves alone what another site wrote into the page, which its rules refuse each time', () => {
  open();
  document.querySelector('script')?.setAttribute('src', 'https://static.example/beacon.min.js/v1');
  fails('script');
  done();
  vi.runAllTimers();
  expect(reload).not.toHaveBeenCalled();
  expect(text()).toBe('');
  expect(sessionStorage.getItem(NOTE)).toBeNull();
});

it('says it only once there is a page to say it in', () => {
  const state = vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading');
  open();
  fails('link[rel="stylesheet"]');
  expect(text()).toBe('');
  state.mockRestore();
  document.dispatchEvent(new Event('DOMContentLoaded'));
  expect(text()).toContain('正在重新打开');
});

it('would do it again in a later release, once a page came whole', () => {
  sessionStorage.setItem(NOTE, '1');
  open();
  done();
  expect(sessionStorage.getItem(NOTE)).toBeNull();
  // What the page asks for later is its own affair.
  fails('script');
  vi.runAllTimers();
  expect(reload).not.toHaveBeenCalled();
  expect(text()).toBe('');
});

it('never loads again without a note of it, nor for a file that the page does without', () => {
  const refuse = (): never => {
    throw new Error('no storage');
  };
  open({ getItem: refuse, setItem: refuse, removeItem: refuse });
  fails('link[rel="icon"]');
  expect(text()).toBe('');
  fails('script');
  vi.runAllTimers();
  expect(reload).not.toHaveBeenCalled();
  expect(text()).toContain('再试一次');
});
