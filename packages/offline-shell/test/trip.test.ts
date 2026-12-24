// @vitest-environment jsdom
/** What a page takes along to the login and finds again behind it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { backFromLogin, goToLogin, loginAddress, SCROLL_BACK_MS, scrollBack, TRIP_MS } from '../src/trip.ts';

const PAGE = 'https://app.test/list?tab=2#third';
const BACK = 'https://app.test/list?tab=2&login=1#third';

const place = { href: PAGE, assign: vi.fn((address: string) => void (place.href = address)) };
/** How far down the page is, and how far down it can be. */
let at: number;
let longest: number;
const scrollTo = vi.fn(({ top }: { top: number }) => void (at = Math.min(top, longest)));

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-24T19:00:00Z') });
  place.href = PAGE;
  at = 0;
  longest = 5_000;
  vi.stubGlobal('location', place);
  vi.stubGlobal('scrollTo', scrollTo);
  vi.stubGlobal('scrollY', 0);
  vi.stubGlobal('innerHeight', 800);
  vi.spyOn(document.documentElement, 'scrollHeight', 'get').mockImplementation(() => longest + 800);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  sessionStorage.clear();
});

describe('the way to the login', () => {
  it('leads back to the same address, which asks the network once', () => {
    expect(loginAddress()).toBe(BACK);
    expect(loginAddress(BACK)).toBe(BACK);
  });

  it('brings back where the page was and what it showed, once', () => {
    vi.stubGlobal('scrollY', 1_234.4);
    goToLogin({ build: 'app-1', answers: { '/api/v1/notes': 'old' } });
    expect(place.assign).toHaveBeenCalledExactlyOnceWith(BACK);
    vi.advanceTimersByTime(TRIP_MS - 1);
    const trip = { address: BACK, top: 1_234, build: 'app-1', answers: { '/api/v1/notes': 'old' } };
    expect(backFromLogin()).toMatchObject(trip);
    expect(backFromLogin()).toBeUndefined();
  });

  it('brings back where the page was when it went, not when it asked for the login', () => {
    goToLogin();
    vi.stubGlobal('scrollY', 640);
    window.dispatchEvent(new Event('pagehide'));
    expect(backFromLogin()).toMatchObject({ address: BACK, top: 640 });
  });

  it('brings nothing to a page that does not come from there, nor much later', () => {
    goToLogin();
    // The owner went back instead.
    place.href = PAGE;
    expect(backFromLogin()).toBeUndefined();
    place.href = BACK;
    expect(backFromLogin()).toBeUndefined();
    goToLogin();
    vi.advanceTimersByTime(TRIP_MS);
    expect(backFromLogin()).toBeUndefined();
    sessionStorage.setItem('app-login-trip', 'not ours');
    expect(backFromLogin()).toBeUndefined();
  });

  it('starts at the top of another address than it left', () => {
    vi.stubGlobal('scrollY', 900);
    goToLogin({ address: 'https://app.test/new?login=1' });
    expect(backFromLogin()).toMatchObject({ top: 0 });
    // Nor does a place count that belongs to where the login did not lead.
    place.href = PAGE;
    goToLogin();
    place.href = 'https://app.test/?login=1';
    expect(backFromLogin()).toMatchObject({ top: 0 });
  });

  it('is gone also without its luggage, when that is too much or there is no room for any', () => {
    const room = new Map<string, string>();
    let most = 1_000;
    vi.stubGlobal('sessionStorage', {
      getItem: (name: string) => room.get(name) ?? null,
      removeItem: (name: string) => room.delete(name),
      setItem: (name: string, value: string) => {
        if (value.length > most) throw new Error('full');
        room.set(name, value);
      },
    });
    vi.stubGlobal('scrollY', 900);
    goToLogin({ build: 'app-1', answers: { '/api/v1/notes': 'x'.repeat(1_000) } });
    expect(backFromLogin()).toMatchObject({ top: 900, answers: {} });
    most = 0;
    goToLogin();
    expect(place.assign).toHaveBeenCalledTimes(2);
    expect(backFromLogin()).toBeUndefined();
  });
});

describe('the place on the page', () => {
  it('is there again as soon as the page is long enough', async () => {
    longest = 100;
    scrollBack(700);
    await vi.advanceTimersByTimeAsync(500);
    expect(scrollTo).not.toHaveBeenCalled();
    longest = 700;
    await vi.advanceTimersByTimeAsync(50);
    expect(at).toBe(700);
    // From then on it is the owner's.
    await vi.advanceTimersByTimeAsync(SCROLL_BACK_MS);
    expect(scrollTo).toHaveBeenCalledOnce();
  });

  it.each(['pointerdown', 'keydown', 'wheel', 'touchmove'])(
    'is the owner’s once they do something: %s',
    async (type) => {
      longest = 100;
      scrollBack(700);
      window.dispatchEvent(new Event(type));
      longest = 5_000;
      await vi.advanceTimersByTimeAsync(500);
      expect(scrollTo).not.toHaveBeenCalled();
    },
  );

  it('is given up when the page stays short, and is the top without one', async () => {
    longest = 100;
    scrollBack(700);
    await vi.advanceTimersByTimeAsync(SCROLL_BACK_MS + 100);
    longest = 5_000;
    await vi.advanceTimersByTimeAsync(500);
    scrollBack(0);
    expect(scrollTo).not.toHaveBeenCalled();
  });
});
