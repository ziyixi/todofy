// @vitest-environment jsdom
/** When a page that opened with kept answers draws itself anew, and when it loads itself again into a new release. */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { Answers } from '../src/answers.ts';
import type { OfflineOptions } from '../src/index.ts';
import type { startQuick as StartQuick } from '../src/quick.ts';

/** What startQuick was given to hold on to: the page's answers and the options of its shell. */
const page = vi.hoisted<{ answers?: unknown; shell?: unknown }>(() => ({}));
const tidy = vi.hoisted(() => vi.fn(() => Promise.resolve()));

vi.mock('../src/answers.ts', () => ({
  Answers: class {
    onFresh = (): void => undefined;
    whole = false;
    leave = vi.fn();
    tidy = tidy;
    constructor() {
      page.answers = this;
    }
  },
}));
vi.mock('../src/index.ts', () => ({
  loginAddress: () => 'https://app.example/?login=1',
  startOffline: (options: unknown) => {
    page.shell = options;
  },
}));

let startQuick: typeof StartQuick;
let scrollTo: MockInstance;
const answers = (): Answers => page.answers as Answers;
const shell = (): OfflineOptions => page.shell as OfflineOptions;

beforeEach(async () => {
  vi.useFakeTimers({ now: Date.parse('2026-12-22T19:00:00Z') });
  scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
  vi.resetModules();
  ({ startQuick } = await import('../src/quick.ts'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  sessionStorage.clear();
  document.body.replaceChildren();
  Reflect.deleteProperty(document, 'startViewTransition');
});

describe('a page whose answers were not the last ones', () => {
  it('reads again', () => {
    const refresh = vi.fn();
    startQuick({ refresh, base: '/_/' });
    expect(shell().base).toBe('/_/');
    expect(answers().whole).toBe(false);
    answers().onFresh();
    expect(refresh).toHaveBeenCalledOnce();
  });

  it('is drawn anew once the owner has put down the field they are in, where they had scrolled to', async () => {
    const redraw = vi.fn(() => Promise.resolve());
    startQuick({ redraw });
    expect(answers().whole).toBe(true);
    const field = document.createElement('input');
    document.body.append(field);
    field.focus();
    answers().onFresh();
    answers().onFresh();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(redraw).not.toHaveBeenCalled();
    field.blur();
    await vi.advanceTimersByTimeAsync(500);
    expect(redraw).toHaveBeenCalledOnce();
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
    answers().onFresh();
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

  it('waits for the next open once the owner has touched it', () => {
    startQuick();
    window.dispatchEvent(new Event('pointerdown'));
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

it('tidies up what is kept when the page has long been there', () => {
  startQuick();
  expect(tidy).not.toHaveBeenCalled();
  vi.advanceTimersByTime(20_000);
  expect(tidy).toHaveBeenCalledOnce();
});
