// @vitest-environment jsdom
/** When a page that opened with kept answers draws itself anew, and that it never loads itself again for a release. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Answers } from '../src/answers.ts';
import type { OfflineOptions } from '../src/index.ts';
import type { askingAlways as AskingAlways, startQuick as StartQuick } from '../src/quick.ts';

/** What startQuick was given to hold on to: the page's answers and the options of its shell. */
const page = vi.hoisted<{ answers?: unknown; shell?: unknown; atWork?: boolean; trip?: object }>(() => ({}));
const { keeping, renewLogin, scrollBack, tidy } = vi.hoisted(() => ({
  keeping: vi.fn(() => 'kept'),
  scrollBack: vi.fn(),
  renewLogin: vi.fn(() => Promise.resolve()),
  tidy: vi.fn(() => Promise.resolve()),
}));

vi.mock('../src/answers.ts', () => ({
  windowOpen: () => document.querySelector('[role="dialog"]') !== null,
  Answers: class {
    onFresh = (): void => undefined;
    whole = false;
    leave = vi.fn();
    trip = page.trip;
    keeping = keeping;
    renewLogin = renewLogin;
    tidy = tidy;
    touched = false;
    typed = false;
    atWork = (): boolean => page.atWork === true;
    constructor() {
      page.answers = this;
    }
  },
}));
vi.mock('../src/trip.ts', () => ({ scrollBack }));
vi.mock('../src/index.ts', () => ({
  startOffline: (options: unknown) => {
    page.shell = options;
  },
}));

let startQuick: typeof StartQuick;
let askingAlways: typeof AskingAlways;
const answers = (): Answers => page.answers as Answers;
const shell = (): OfflineOptions => page.shell as OfflineOptions;

beforeEach(async () => {
  vi.useFakeTimers({ now: Date.parse('2026-12-22T19:00:00Z') });
  vi.resetModules();
  ({ askingAlways, startQuick } = await import('../src/quick.ts'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  renewLogin.mockClear();
  scrollBack.mockClear();
  document.body.replaceChildren();
  delete page.atWork;
  delete page.trip;
});

describe('a page whose answers were not the last ones', () => {
  const SINCE = Date.parse('2026-12-22T18:59:00Z');
  /** A page's queries, some of which cannot be read. */
  const failing = () => {
    const query = (status: string, dataUpdatedAt: number) => ({ state: { status, dataUpdatedAt }, setState: vi.fn() });
    const all = {
      good: query('success', SINCE),
      bad: query('error', SINCE),
      new: query('pending', 0),
      never: query('error', 0),
      // What it has is from before the kept copy that is no good.
      before: query('error', SINCE - 1),
    };
    type Query = (typeof all)['good'];
    /** The queries that are asked for again. */
    const again: string[] = [];
    const invalidateQueries = vi.fn(({ predicate }: { predicate: (query: Query) => boolean }): Promise<void> => {
      for (const [name, one] of Object.entries(all)) if (predicate(one)) again.push(name);
      return Promise.resolve();
    });
    return { ...all, again, invalidateQueries, getQueryCache: () => ({ getAll: () => Object.values(all) }) };
  };
  const emptied = { data: undefined, dataUpdatedAt: 0 };

  it('reads again, and stays as it is when something else came', async () => {
    const queries = failing();
    startQuick({ queries, base: '/_/' });
    expect(shell().base).toBe('/_/');
    expect(answers().whole).toBe(false);
    answers().onFresh(false, SINCE);
    await vi.advanceTimersByTimeAsync(0);
    expect(queries.invalidateQueries).toHaveBeenCalledOnce();
    expect(queries.bad.setState).not.toHaveBeenCalled();
  });

  it('takes only what fails twice from the page, and once it has', async () => {
    const queries = failing();
    let read = (): void => undefined;
    queries.invalidateQueries.mockReturnValue(new Promise((resolve) => (read = resolve)));
    startQuick({ queries });
    answers().onFresh(true, SINCE);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(queries.bad.setState).not.toHaveBeenCalled();
    read();
    await vi.advanceTimersByTimeAsync(0);
    expect(queries.bad.setState).toHaveBeenCalledExactlyOnceWith(emptied);
    expect(queries.good.setState).not.toHaveBeenCalled();
    expect(queries.new.setState).not.toHaveBeenCalled();
  });

  it('neither asks for nor takes what the page had before it was given a kept copy', async () => {
    const queries = failing();
    startQuick({ queries });
    answers().onFresh(true, SINCE);
    await vi.advanceTimersByTimeAsync(0);
    expect(queries.again).toEqual(['good', 'bad', 'new', 'never']);
    expect(queries.bad.setState).toHaveBeenCalledOnce();
    expect(queries.before.setState).not.toHaveBeenCalled();
  });

  it('takes nothing from under what the owner is typing', async () => {
    const queries = failing();
    startQuick({ queries });
    page.atWork = true;
    answers().onFresh(true, SINCE);
    await vi.advanceTimersByTimeAsync(0);
    expect(queries.invalidateQueries).toHaveBeenCalledOnce();
    expect(queries.bad.setState).not.toHaveBeenCalled();
  });

  it('is drawn anew once the owner has put down the field they are in', async () => {
    const redraw = vi.fn(() => Promise.resolve());
    startQuick({ redraw });
    expect(answers().whole).toBe(true);
    const field = document.createElement('input');
    document.body.append(field);
    field.focus();
    answers().onFresh(true, SINCE);
    answers().onFresh(false, SINCE);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(redraw).not.toHaveBeenCalled();
    field.blur();
    await vi.advanceTimersByTimeAsync(500);
    // A failure in between is not forgotten.
    expect(redraw).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('is drawn anew under and in an open window, but not over words in one', async () => {
    const redraw = vi.fn(() => Promise.resolve());
    startQuick({ redraw });
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.append(dialog);
    answers().onFresh(false, SINCE);
    expect(redraw).toHaveBeenCalledOnce();
    answers().typed = true;
    answers().onFresh(false, SINCE);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(redraw).toHaveBeenCalledOnce();
    dialog.remove();
    await vi.advanceTimersByTimeAsync(500);
    expect(redraw).toHaveBeenCalledTimes(2);
  });
});

describe('a new release', () => {
  it('is looked for at once, and is there at the next open: the page does not load itself again', () => {
    startQuick();
    expect(shell().lookNow).toBe(true);
    expect(shell().onUpdate).toBeUndefined();
  });

  describe('that cannot be looked for', () => {
    const unregister = vi.fn(() => Promise.resolve(true));
    const names = ['offline-shell-1', 'offline-shell-later', 'app-answers /app-1.js', 'of-the-app'];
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

    // The next open is the network's.
    it.each([
      ['its page', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }],
      ['that there is none', { status: 404 }],
    ])('gives way to a release from before the worker, which answers %s', async (_, init) => {
      asked.mockImplementation(() => Promise.resolve(new Response('', init)));
      startQuick();
      shell().onLookFailed?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(unregister).toHaveBeenCalledOnce();
      expect(gone.sort()).toEqual(names.slice(0, 3).sort());
      expect(answers().leave).not.toHaveBeenCalled();
    });
  });
});

it('goes back to where the page was before the login', async () => {
  startQuick();
  expect(scrollBack).toHaveBeenLastCalledWith(0);
  page.trip = { top: 700 };
  vi.resetModules();
  ({ startQuick } = await import('../src/quick.ts'));
  startQuick();
  expect(scrollBack).toHaveBeenLastCalledWith(700);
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
