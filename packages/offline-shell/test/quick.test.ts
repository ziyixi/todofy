// @vitest-environment jsdom
/** When a page that opened with kept answers draws itself anew, and when it loads itself again into a new release. */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { Answers } from '../src/answers.ts';
import type { OfflineOptions } from '../src/index.ts';
import type { askingAlways as AskingAlways, startQuick as StartQuick } from '../src/quick.ts';

/** What startQuick was given to hold on to: the page's answers and the options of its shell. */
const page = vi.hoisted<{ answers?: unknown; shell?: unknown; atWork?: boolean }>(() => ({}));
const { keeping, renewLogin, tidy } = vi.hoisted(() => ({
  keeping: vi.fn(() => 'kept'),
  renewLogin: vi.fn(() => Promise.resolve()),
  tidy: vi.fn(() => Promise.resolve()),
}));

vi.mock('../src/answers.ts', () => ({
  ANSWERS: 'app-answers',
  windowOpen: () => document.querySelector('[role="dialog"]') !== null,
  Answers: class {
    onFresh = (): void => undefined;
    whole = false;
    leave = vi.fn();
    keeping = keeping;
    renewLogin = renewLogin;
    tidy = tidy;
    touched = false;
    atWork = (): boolean => page.atWork === true;
    address = (): string => 'https://app.example/?login=1';
    constructor() {
      page.answers = this;
    }
  },
}));
vi.mock('../src/index.ts', () => ({
  startOffline: (options: unknown) => {
    page.shell = options;
  },
}));

let startQuick: typeof StartQuick;
let askingAlways: typeof AskingAlways;
let scrollTo: MockInstance;
const answers = (): Answers => page.answers as Answers;
const shell = (): OfflineOptions => page.shell as OfflineOptions;

beforeEach(async () => {
  vi.useFakeTimers({ now: Date.parse('2026-12-22T19:00:00Z') });
  scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
  vi.resetModules();
  ({ askingAlways, startQuick } = await import('../src/quick.ts'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  renewLogin.mockClear();
  sessionStorage.clear();
  document.body.replaceChildren();
  delete page.atWork;
  Reflect.deleteProperty(document, 'startViewTransition');
});

describe('a page whose answers were not the last ones', () => {
  it('reads again, and from nothing once a read has failed', () => {
    const queries = { invalidateQueries: vi.fn(), resetQueries: vi.fn() };
    startQuick({ queries, base: '/_/' });
    expect(shell().base).toBe('/_/');
    expect(answers().whole).toBe(false);
    answers().onFresh(false);
    expect(queries.invalidateQueries).toHaveBeenCalledOnce();
    expect(queries.resetQueries).not.toHaveBeenCalled();
    answers().onFresh(true);
    expect(queries.resetQueries).toHaveBeenCalledOnce();
    // What the owner is typing would go with the content.
    page.atWork = true;
    answers().onFresh(true);
    expect(queries.resetQueries).toHaveBeenCalledOnce();
    expect(queries.invalidateQueries).toHaveBeenCalledTimes(2);
  });

  it('is drawn anew once the owner has put down the field they are in, where they had scrolled to', async () => {
    const redraw = vi.fn(() => Promise.resolve());
    startQuick({ redraw });
    expect(answers().whole).toBe(true);
    const field = document.createElement('input');
    document.body.append(field);
    field.focus();
    answers().onFresh(true);
    answers().onFresh(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(redraw).not.toHaveBeenCalled();
    field.blur();
    await vi.advanceTimersByTimeAsync(500);
    // A failure in between is not forgotten.
    expect(redraw).toHaveBeenCalledExactlyOnceWith(true);
    expect(scrollTo).toHaveBeenCalledWith(window.scrollX, window.scrollY);
  });

  it('keeps the old picture until it is drawn, without a fade', async () => {
    const drawn: string[] = [];
    const skipTransition = vi.fn(() => drawn.push('shown'));
    Object.defineProperty(document, 'startViewTransition', {
      configurable: true,
      value: (draw: () => Promise<void>) => ({
        ready: Promise.reject(new Error('skipped')),
        updateCallbackDone: draw(),
        skipTransition,
      }),
    });
    startQuick({ redraw: () => Promise.resolve(void drawn.push('drawn')) });
    answers().onFresh(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(drawn).toEqual(['drawn', 'shown']);
  });
});

describe('a new release', () => {
  it('is loaded at once while the owner has not touched the page, once a minute at most', () => {
    startQuick();
    expect(shell().lookNow).toBe(true);
    shell().onUpdate?.();
    shell().onUpdate?.();
    expect(answers().leave).toHaveBeenCalledExactlyOnceWith('https://app.example/?login=1');
    vi.advanceTimersByTime(60_000);
    shell().onUpdate?.();
    expect(answers().leave).toHaveBeenCalledTimes(2);
  });

  describe('that cannot be looked for', () => {
    const unregister = vi.fn(() => Promise.resolve(true));
    const names = ['offline-shell-1', 'offline-shell-later', 'app-answers', 'of-the-app'];
    const asked = vi.fn<(script: string) => Promise<Response>>();
    let gone: string[];

    beforeEach(() => {
      gone = [];
      vi.stubGlobal('fetch', asked);
      vi.stubGlobal('caches', {
        keys: () => Promise.resolve(names),
        delete: (name: string) => Promise.resolve(gone.push(name) > 0),
      });
      const workers = { getRegistration: () => Promise.resolve({ unregister }) };
      Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: workers });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      unregister.mockClear();
      Reflect.deleteProperty(navigator, 'serviceWorker');
    });

    it.each([
      [
        'a script that is there',
        () => Promise.resolve(new Response('', { headers: { 'content-type': 'text/javascript' } })),
      ],
      [
        'a service in trouble',
        () => Promise.resolve(new Response('', { status: 503, headers: { 'content-type': 'text/html' } })),
      ],
      ['no network', () => Promise.reject(new TypeError('no network'))],
    ])('leaves all as it is, but for the login: %s', async (_, answer) => {
      asked.mockImplementation(answer);
      startQuick({ base: '/_/' });
      shell().onLookFailed?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(renewLogin).toHaveBeenCalledExactlyOnceWith('/_/sw.js');
      expect(unregister).not.toHaveBeenCalled();
      expect(gone).toEqual([]);
      expect(answers().leave).not.toHaveBeenCalled();
    });

    it.each([
      ['its page', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }],
      ['that there is none', { status: 404 }],
    ])('gives way to a release from before the worker, which answers %s', async (_, init) => {
      asked.mockImplementation(() => Promise.resolve(new Response('', init)));
      startQuick();
      shell().onLookFailed?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(unregister).toHaveBeenCalledOnce();
      expect(gone).toEqual(names.slice(0, 3));
      expect(answers().leave).toHaveBeenCalledExactlyOnceWith('https://app.example/?login=1');
    });
  });

  it('waits for the next open once the owner has touched it', () => {
    startQuick();
    answers().touched = true;
    shell().onUpdate?.();
    expect(answers().leave).not.toHaveBeenCalled();
  });

  it('waits for the next open where the browser keeps no note of the last time', () => {
    startQuick();
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    shell().onUpdate?.();
    expect(answers().leave).not.toHaveBeenCalled();
  });
});

it('keeps nothing of an app whose answers are the owner’s own', () => {
  const send = (): Promise<Response> => Promise.resolve(new Response());
  expect(askingAlways(send)).toBe('kept');
  expect(keeping).toHaveBeenCalledExactlyOnceWith(send, { only: [] });
});

it('tidies up what is kept when the page has long been there', () => {
  startQuick();
  expect(tidy).not.toHaveBeenCalled();
  vi.advanceTimersByTime(20_000);
  expect(tidy).toHaveBeenCalledOnce();
});
