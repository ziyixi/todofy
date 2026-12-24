// @vitest-environment jsdom
/** What a page shows of the answers it was given last, and what it does when the login has run out. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Answers, FAILED_AGAIN_MS, LOGIN_AGAIN_MS, PACK_LENGTH, keyOf } from '../src/answers.ts';
import { ANSWERS, KEEP_LENGTH, KEEP_MOST, KEEP_MS } from '../src/kept.ts';
import { LOGIN_PARAMETER, type Trip } from '../src/trip.ts';

const NOTES = '/api/v1/notes';
const NOW = Date.parse('2026-12-22T19:00:00Z');

interface Call {
  readonly httpMethod: string;
  readonly url: string;
}
const get = (url: string): Call => ({ httpMethod: 'GET', url });

/** The browser's cache, by the whole address. */
class FakeCaches {
  readonly all = new Map<string, Map<string, Response>>();
  open(name: string) {
    const kept = this.all.get(name) ?? new Map<string, Response>();
    this.all.set(name, kept);
    const key = (asked: string | { url: string }) => (typeof asked === 'string' ? asked : asked.url);
    return Promise.resolve({
      put: (asked: string, answer: Response) => Promise.resolve(void kept.set(asked, answer)),
      match: (asked: { url: string }) => Promise.resolve(kept.get(key(asked))?.clone()),
      delete: (asked: { url: string }) => Promise.resolve(kept.delete(key(asked))),
      keys: () => Promise.resolve([...kept.keys()].map((url) => ({ url }))),
    });
  }
  match(url: string, { cacheName }: { cacheName: string }) {
    return Promise.resolve(this.all.get(cacheName)?.get(url)?.clone());
  }
  delete(name: string) {
    return Promise.resolve(this.all.delete(name));
  }
  keys() {
    return Promise.resolve([...this.all.keys()]);
  }
  /** The addresses kept for a build. */
  names(build = 'app-1'): string[] {
    return [...(this.all.get(`${ANSWERS} /assets/${build}.js`)?.keys() ?? [])];
  }
}

let kept: FakeCaches;
/** What the service answers now, and what it was asked. */
let service: Map<string, string | number>;
let asked: string[];
/** Answers held back until `release`. */
let held: (() => void)[] | null;

const send = async ({ httpMethod, url }: Call): Promise<Response> => {
  asked.push(httpMethod === 'GET' ? url : `${httpMethod} ${url}`);
  const { [0]: path = '' } = url.split('?');
  // A network is slower than the device.
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  if (held !== null) await new Promise<void>((resolve) => held?.push(resolve));
  const answer = service.get(path) ?? 404;
  if (answer === 0) throw new TypeError('no network');
  return typeof answer === 'number'
    ? new Response('{}', { status: answer })
    : new Response(answer, { headers: { 'content-type': 'application/json' } });
};

/** A page load: the page's answers, the transport in front of the service, and what it was told. */
function load() {
  const answers = new Answers();
  const left: string[] = [];
  const trips: Omit<Trip, 'top'>[] = [];
  const onFresh = vi.fn<(failed: boolean, since: number) => void>();
  answers.onFresh = onFresh;
  /** What the page was told: whether something failed, each time. */
  const told = (): boolean[] => onFresh.mock.calls.map(([failed]) => failed);
  answers.leave = (trip) => {
    left.push(trip.address);
    trips.push(trip);
  };
  const through = answers.keeping(send, { only: [/\/(?:notes(?:\/7)?|people|long|unknown|first|note-\d+)$/] });
  const read = (url = NOTES): Promise<string> => through(get(url)).then((answer) => answer.text());
  return { answers, left, trips, onFresh, told, through, read };
}

const settle = (ms = 50): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

/** Lets the answers that were held back come. */
async function release(): Promise<void> {
  const waiting = held ?? [];
  held = null;
  for (const go of waiting) go();
  await settle();
}

/** The page is of this build. One that comes by the network has another site's script as well. */
function script(name: string, ...others: string[]): void {
  const scripts = [`/assets/${name}.js`, ...others].map((src) => {
    const built = document.createElement('script');
    built.type = 'module';
    built.src = src;
    return built;
  });
  document.head.replaceChildren(...scripts);
}
const NOT_OURS = 'https://statistics.test/beacon.js';

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  kept = new FakeCaches();
  vi.stubGlobal('caches', kept);
  service = new Map([[NOTES, 'old']]);
  asked = [];
  held = null;
  script('app-1');
});

/** The owner does something on the page. */
const touch = (): boolean => window.dispatchEvent(new Event('pointerdown'));

afterEach(async () => {
  // What is still under way belongs to this test.
  await settle();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  document.body.replaceChildren();
  history.replaceState(null, '', '/');
});

describe('the first read of a page load', () => {
  it('is answered with what came last while the service is asked, and the page is told of another answer', async () => {
    expect(await load().read()).toBe('old');
    await settle();
    service.set(NOTES, 'new');
    held = [];
    const page = load();
    expect(await page.read()).toBe('old');
    expect(asked).toEqual([NOTES, NOTES]);
    expect(page.onFresh).not.toHaveBeenCalled();
    await release();
    expect(page.told()).toEqual([false]);
    // The page reads again, and the service is not asked a third time.
    expect(await page.read()).toBe('new');
    expect(asked).toHaveLength(2);
    // Later reads are the service's again.
    await settle(2_000);
    service.set(NOTES, 'newest');
    expect(await page.read()).toBe('newest');
    expect(await load().read()).toBe('newest');
  });

  it('says nothing when the same came', async () => {
    await load().read();
    await settle();
    const page = load();
    expect(await page.read()).toBe('old');
    await settle();
    expect(page.onFresh).not.toHaveBeenCalled();
  });

  it('leaves it to the page to ask again and say what is wrong when nothing came', async () => {
    await load().read();
    await settle();
    service.set(NOTES, 500);
    const page = load();
    expect(await page.read()).toBe('old');
    await settle(FAILED_AGAIN_MS - 100);
    // Most failures are over in a moment.
    expect(page.onFresh).not.toHaveBeenCalled();
    await settle(200);
    expect(page.told()).toEqual([true]);
    expect((await page.through(get(NOTES))).status).toBe(500);
  });

  it('says nothing of a failure that is over by the time the page has read again for another reason', async () => {
    const PEOPLE = '/api/v1/people';
    service.set(PEOPLE, 'nobody');
    const before = load();
    await Promise.all([before.read(), before.read(PEOPLE)]);
    await settle();
    service.set(NOTES, 'new').set(PEOPLE, 500);
    const page = load();
    page.onFresh.mockImplementation(() => {
      service.set(PEOPLE, 'somebody');
      void Promise.all([page.read(), page.read(PEOPLE)]);
    });
    expect(await Promise.all([page.read(), page.read(PEOPLE)])).toEqual(['old', 'nobody']);
    await settle(3 * FAILED_AGAIN_MS);
    expect(page.told()).toEqual([false]);
  });

  it('keeps what a slower read shows until that is there too, when another came to nothing', async () => {
    service.set('/api/v1/people', 'nobody');
    const before = load();
    await Promise.all([before.read(), before.read('/api/v1/people')]);
    await settle();
    service.set(NOTES, 'new').set('/api/v1/unknown', 500).set('/api/v1/people', 500);
    const page = load();
    held = [];
    const slow = page.read('/api/v1/unknown');
    await settle(1);
    const waiting = held;
    held = null;
    expect(await page.read()).toBe('old');
    expect(await page.read('/api/v1/people')).toBe('nobody');
    await settle(2 * FAILED_AGAIN_MS);
    // What is new need not wait.
    expect(page.told()).toEqual([false]);
    for (const go of waiting) go();
    await slow;
    await settle(2 * FAILED_AGAIN_MS);
    expect(page.told()).toEqual([false, true]);
  });

  it.each([
    ['is refused', 500],
    ['never comes', 0],
  ])('shows what it showed when a read %s, until it is asked for once more', async (_, failure) => {
    const PEOPLE = '/api/v1/people';
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('no network')));
    service.set(PEOPLE, 'nobody');
    const before = load();
    await Promise.all([before.read(), before.read(PEOPLE)]);
    await settle();
    service.set(NOTES, 'new').set(PEOPLE, failure);
    const page = load();
    const joined: Promise<string>[] = [];
    page.onFresh.mockImplementationOnce(() => joined.push(page.read(), page.read(PEOPLE)));
    held = [];
    expect(await Promise.all([page.read(), page.read(PEOPLE)])).toEqual(['old', 'nobody']);
    await settle(1);
    const [noteCame, personFails] = held;
    held = null;
    noteCame?.();
    await settle();
    // The page reads again for the note while the other read is still under way, and joins it.
    personFails?.();
    expect(await Promise.all(joined)).toEqual(['new', 'nobody']);
    // Nor does a read of its own say more than the page has been told.
    expect(await page.read(PEOPLE)).toBe('nobody');
    expect(page.told()).toEqual([false]);
    await settle(2 * FAILED_AGAIN_MS);
    expect(page.told()).toEqual([false, true]);
    const status = page.through(get(PEOPLE)).then((answer) => answer.status);
    expect(await status.catch(() => 0)).toBe(failure);
  });

  it('is asked for once more alone: what came before it is not asked for a second time, however long ago', async () => {
    const PEOPLE = '/api/v1/people';
    service.set(PEOPLE, 'nobody');
    const before = load();
    await Promise.all([before.read(), before.read(PEOPLE)]);
    await settle();
    service.set(PEOPLE, 500);
    const page = load();
    held = [];
    expect(await Promise.all([page.read(), page.read(PEOPLE)])).toEqual(['old', 'nobody']);
    await settle(1);
    const [noteCame, personFails] = held;
    held = null;
    noteCame?.();
    // A service that gives up only after a while.
    await settle(20_000);
    asked = [];
    const again: Promise<string>[] = [];
    page.onFresh.mockImplementationOnce(() => {
      service.set(NOTES, 500).set(PEOPLE, 'somebody');
      again.push(page.read(), page.read(PEOPLE));
    });
    personFails?.();
    await settle(2 * FAILED_AGAIN_MS);
    expect(page.told()).toEqual([true]);
    expect(await Promise.all(again)).toEqual(['old', 'somebody']);
    expect(asked).toEqual([PEOPLE]);
    // After that every read is the service's.
    await settle(10_000);
    expect((await page.through(get(NOTES))).status).toBe(500);
  });

  it('is asked for once more when there is a network, and stands until then', async () => {
    await load().read();
    await settle();
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    service.set(NOTES, 0);
    const page = load();
    expect(await page.read()).toBe('old');
    await settle(60_000);
    expect(page.onFresh).not.toHaveBeenCalled();
    // The page's own next look finds nothing, and does not take the copy for news.
    await expect(page.read()).rejects.toThrow('no network');
    online.mockReturnValue(true);
    service.set(NOTES, 'new');
    window.dispatchEvent(new Event('online'));
    await settle(FAILED_AGAIN_MS);
    expect(page.told()).toEqual([true]);
    expect(await page.read()).toBe('new');
  });

  it('has failed when its answer breaks off in the middle', async () => {
    await load().read();
    await settle();
    const answers = new Answers();
    const onFresh = vi.fn<(failed: boolean) => void>();
    answers.onFresh = onFresh;
    const broken = (): Response => {
      let sent = 0;
      const pull = (body: ReadableStreamDefaultController<Uint8Array>): void => {
        sent += 1;
        if (sent === 1) body.enqueue(new TextEncoder().encode('ne'));
        else body.error(new TypeError('network error'));
      };
      return new Response(new ReadableStream({ pull }));
    };
    const through = answers.keeping(() => Promise.resolve(broken()), { only: [/notes$/] });
    expect(await (await through(get(NOTES))).text()).toBe('old');
    await settle(2 * FAILED_AGAIN_MS);
    expect(onFresh).toHaveBeenCalledExactlyOnceWith(true, expect.any(Number));
    await expect(through(get(NOTES))).rejects.toThrow('network error');
    expect(kept.names()).toEqual([NOTES]);
  });

  it('says since when the page has shown what is not true any more, and nothing of what it had before', async () => {
    const PEOPLE = '/api/v1/people';
    service.set(PEOPLE, 'nobody');
    const before = load();
    await Promise.all([before.read(), before.read(PEOPLE)]);
    await settle();
    const page = load();
    await page.read();
    await settle(60_000);
    expect(page.onFresh).not.toHaveBeenCalled();
    service.set(PEOPLE, 500);
    const shown = Date.now();
    expect(await page.read(PEOPLE)).toBe('nobody');
    await settle(2 * FAILED_AGAIN_MS);
    expect(page.onFresh.mock.calls).toEqual([[true, shown]]);
  });

  it('is not one for a time that has moved on since the page opened', async () => {
    const since = (at: number): string => `${NOTES}?since=${encodeURIComponent(new Date(at).toISOString())}`;
    // Yesterday the page was open for a while: both distances from now are kept.
    const yesterday = load();
    await yesterday.read(since(NOW - 3_600_001));
    await yesterday.read(since(NOW - 3_900_001));
    await settle();
    expect(kept.names()).toHaveLength(2);
    service.set(NOTES, 'new');
    const page = load();
    expect(await page.read(since(NOW - 3_600_001))).toBe('old');
    await settle(5_000);
    expect(await page.read(since(NOW - 3_900_001))).toBe('new');
  });

  it('is asked once for two readers', async () => {
    held = [];
    const page = load();
    const both = Promise.all([page.read(), page.read()]);
    await release();
    expect(await both).toEqual(['old', 'old']);
    expect(asked).toHaveLength(1);
  });

  it('asks once for what is not kept, however many kept answers are replaced after it', async () => {
    const PEOPLE = '/api/v1/people';
    const INBOX = '/api/v1/inbox';
    service.set(PEOPLE, 'nobody').set(INBOX, 'one letter');
    const before = load();
    await Promise.all([before.read(), before.read(PEOPLE)]);
    await settle();
    service.set(NOTES, 'new').set(PEOPLE, 'somebody');
    const page = load();
    asked = [];
    // The page reads all of it again each time it is told, as a page's queries do.
    const all = (): Promise<string[]> => Promise.all([page.read(), page.read(PEOPLE), page.read(INBOX)]);
    page.onFresh.mockImplementation(() => void all());
    held = [];
    const [notes, people, inbox] = [page.read(), page.read(PEOPLE), page.read(INBOX)];
    expect(await Promise.all([notes, people])).toEqual(['old', 'nobody']);
    await settle(1);
    const [noteCame, personCame, letterCame] = held;
    held = null;
    noteCame?.();
    await settle(200);
    expect(page.onFresh).toHaveBeenCalledTimes(1);
    // Told while the letter was still on its way, the page waits for the same one.
    letterCame?.();
    expect(await inbox).toBe('one letter');
    await settle(200);
    personCame?.();
    await settle(200);
    expect(page.onFresh).toHaveBeenCalledTimes(2);
    expect(await all()).toEqual(['new', 'somebody', 'one letter']);
    expect(asked).toEqual([NOTES, PEOPLE, INBOX]);
    // It is not kept, and a later read is the service's.
    expect(kept.names()).toEqual([NOTES, PEOPLE]);
    await settle(2_000);
    service.set(INBOX, 'two letters');
    expect(await page.read(INBOX)).toBe('two letters');
  });

  it('tells a page that draws itself anew once everything it asked for is there', async () => {
    service.set('/api/v1/people', 'nobody');
    const before = load();
    await Promise.all([before.read(), before.read('/api/v1/people')]);
    await settle();
    service.set(NOTES, 'new');
    const page = load();
    page.answers.whole = true;
    held = [];
    expect(await Promise.all([page.read(), page.read('/api/v1/people')])).toEqual(['old', 'nobody']);
    await settle(1);
    const [noteCame, personCame] = held;
    held = null;
    noteCame?.();
    await settle(200);
    expect(page.onFresh).not.toHaveBeenCalled();
    personCame?.();
    await settle(200);
    expect(page.onFresh).toHaveBeenCalledOnce();
  });
});

describe('what is kept', () => {
  it('counts a time in the address by its distance from now', () => {
    const now = NOW + 754_321;
    const day = (end: number): string =>
      `${NOTES}?start_time=${encodeURIComponent(new Date(end - 86_400_000).toISOString())}&size=5`;
    expect(keyOf(day(now), now)).toBe(keyOf(day(now + 7_000_000), now + 7_000_100));
    expect(keyOf(day(now), now)).not.toBe(keyOf(day(now - 86_400_000), now));
    expect(keyOf(`${NOTES}?day=2026-12-22`, NOW)).toBe(`${NOTES}?day=2026-12-22`);
  });

  it('knows the beginning of a day by itself, whatever the time is now', () => {
    const since = (time: string): string => `${NOTES}?after=${encodeURIComponent(time)}`;
    for (const time of ['2026-12-22T08:00:00Z', '2026-12-21T18:30:00.000Z'])
      expect(keyOf(since(time), NOW + 754_321)).toBe(keyOf(since(time), NOW + 9_000_000));
    expect(keyOf(since('2026-12-22T08:00:00Z'), NOW)).not.toBe(keyOf(since('2026-12-21T08:00:00Z'), NOW));
  });

  it('is only what the app names, and neither a refusal nor a very long answer', async () => {
    const page = load();
    service.set('/api/v1/secret', 'key');
    service.set('/api/v1/long', 'x'.repeat(KEEP_LENGTH + 1));
    // A name in the query is not the address.
    for (const url of ['/api/v1/secret', '/api/v1/secret?of=/notes', '/api/v1/long', '/api/v1/unknown'])
      await page.read(url);
    await settle();
    expect(kept.names()).toEqual([]);
    expect(await load().read('/api/v1/secret')).toBe('key');
    expect(asked).toHaveLength(5);
  });

  it('goes with every change, and what was asked before the change is not kept', async () => {
    const page = load();
    await page.read();
    await settle();
    held = [];
    const late = page.read();
    const changed = page.through({ httpMethod: 'POST', url: NOTES });
    await release();
    await Promise.all([late, changed]);
    await settle();
    expect(kept.names()).toEqual([]);
    service.set(NOTES, 'changed');
    expect(await page.read()).toBe('changed');
    await settle();
    expect(kept.names()).toEqual([NOTES]);
  });

  it('is asked for again after a change, also while a read from before it is under way', async () => {
    const page = load();
    held = [];
    const before = page.read();
    const change = page.through({ httpMethod: 'POST', url: `${NOTES}:sort` });
    const after = page.read();
    await settle();
    expect(asked).toEqual([NOTES, `POST ${NOTES}:sort`, NOTES]);
    await release();
    await Promise.all([before, change, after]);
  });

  it('is shown for a week, and never by another build', async () => {
    await load().read();
    await settle();
    script('app-2');
    service.set(NOTES, 'newer');
    expect(await load().read()).toBe('newer');
    await settle();
    service.set(NOTES, 'newest');
    vi.setSystemTime(Date.now() + KEEP_MS);
    expect(await load().read()).toBe('newest');
  });

  it('is shown by a page that was loaded in another way: only its own script names the build', async () => {
    script('app-1', NOT_OURS);
    await load().read();
    await settle();
    script('app-1');
    service.set(NOTES, 'new');
    expect(await load().read()).toBe('old');
  });

  it('stays although a tab is still open on the release before, whose own goes when a page is tidied up', async () => {
    const earlier = load();
    await earlier.read();
    await settle();
    script('app-2');
    service.set(NOTES, 'of today');
    await load().read();
    await settle();
    script('app-1');
    await earlier.read();
    await earlier.answers.tidy();
    await settle();
    script('app-2');
    service.set(NOTES, 'new');
    const page = load();
    expect(await page.read()).toBe('of today');
    await settle();
    await page.answers.tidy();
    expect([...kept.all.keys()]).toEqual([`${ANSWERS} /assets/app-2.js`]);
    // Nor does a change leave anything of any of them.
    script('app-1');
    await earlier.read();
    await settle();
    script('app-2');
    await page.through({ httpMethod: 'POST', url: NOTES });
    await settle();
    expect([...kept.all.keys()]).toEqual([]);
  });

  it('is tidied up: the old and the most of too many go', async () => {
    const page = load();
    service.set('/api/v1/first', 'first');
    await page.read('/api/v1/first');
    await settle();
    vi.setSystemTime(NOW + KEEP_MS);
    for (let at = 0; at < KEEP_MOST + 2; at += 1) {
      service.set(`/api/v1/note-${String(at)}`, 'note');
      await page.read(`/api/v1/note-${String(at)}`);
      await settle(1);
    }
    await page.answers.tidy();
    const names = kept.names();
    expect(names).toHaveLength(KEEP_MOST);
    expect(names).not.toContain('/api/v1/first');
    expect(names).not.toContain('/api/v1/note-1');
    expect(names).toContain('/api/v1/note-2');
  });

  it('is nothing in a browser without caches, where the page works as before', async () => {
    vi.unstubAllGlobals();
    expect(await load().read()).toBe('old');
    service.set(NOTES, 'new');
    const page = load();
    expect(await page.read()).toBe('new');
    service.set(NOTES, 401);
    expect((await page.through(get(NOTES))).status).toBe(401);
    expect(page.left).toEqual([]);
  });
});

describe('a login that has run out', () => {
  const whole = (path = NOTES): string => location.origin + path;
  const access = (): void => {
    service.set(NOTES, 0);
    // What a page sees of Access sending it to the login.
    vi.stubGlobal('fetch', () => Promise.resolve({ type: 'opaqueredirect', status: 0 }));
  };

  it('is renewed by going there, with what came last on the page meanwhile', async () => {
    history.replaceState(null, '', '/notes?tab=2');
    await load().read();
    await settle();
    access();
    const page = load();
    expect(await page.read()).toBe('old');
    await settle();
    expect(page.trips).toEqual([
      { address: `${location.origin}/notes?tab=2&login=1`, build: '/assets/app-1.js', answers: { [whole()]: 'old' } },
    ]);
    // It does not say that anything failed, however long the login takes: the page is about to go.
    await settle(3 * FAILED_AGAIN_MS);
    expect(page.onFresh).not.toHaveBeenCalled();
    // On the device it may be somebody else who opens the page next.
    expect(kept.names()).toEqual([]);
    history.replaceState(null, '', '/notes?tab=2&login=1');
    service.set(NOTES, 'new');
    expect(await load().read()).toBe('new');
  });

  it('takes nothing from a read whose copy was still being looked up', async () => {
    const other = `${NOTES}/7`;
    service.set(other, 'another');
    const before = load();
    await Promise.all([before.read(), before.read(other)]);
    await settle();
    access();
    service.set(other, 0);
    const match = kept.match.bind(kept);
    vi.spyOn(kept, 'match').mockImplementation(async (url, options) => {
      if (url === other) await new Promise((resolve) => setTimeout(resolve, 100));
      return match(url, options);
    });
    const page = load();
    const both = Promise.all([page.read(), page.read(other)]);
    await settle(200);
    expect(page.trips).toHaveLength(1);
    expect(await both).toEqual(['old', 'another']);
  });

  /** The page comes back from the login with this. */
  const back = (trip: Partial<Trip> & { readonly at?: number }): ReturnType<typeof load> => {
    history.replaceState(null, '', `/notes?${LOGIN_PARAMETER}=1`);
    const luggage = { address: location.href, top: 0, build: '/assets/app-1.js', answers: {}, at: NOW, ...trip };
    sessionStorage.setItem('app-login-trip', JSON.stringify(luggage));
    return load();
  };

  it('has the page look as before behind it, until the service has given what is new', async () => {
    service.set(NOTES, 'new');
    // It comes by the network, and the page that left came from the device.
    script('app-1', NOT_OURS);
    held = [];
    const page = back({ answers: { [whole()]: 'old' } });
    expect(await page.read()).toBe('old');
    await release();
    expect(page.told()).toEqual([false]);
    expect(await page.read()).toBe('new');
    // Only the page that comes from the login has it.
    expect(sessionStorage).toHaveLength(0);
  });

  it('has nothing for another release behind it, nor after a change', async () => {
    service.set(NOTES, 'new');
    expect(await back({ build: '/assets/app-0.js', answers: { [whole()]: 'old' } }).read()).toBe('new');
    await settle();
    const page = back({ answers: { [whole()]: 'old' } });
    await page.through({ httpMethod: 'POST', url: NOTES });
    expect(await page.read()).toBe('new');
    const tidied = back({ answers: { [whole()]: 'old' } });
    await tidied.answers.tidy();
    expect(tidied.answers.trip).toBeUndefined();
  });

  it('takes along all that is kept, also what the page has not asked for yet, and again what it brought back', async () => {
    const other = `${NOTES}/7?since=${encodeURIComponent(new Date(NOW - 3_600_001).toISOString())}`;
    service.set(`${NOTES}/7`, 'another');
    const before = load();
    await Promise.all([before.read(), before.read(other)]);
    await settle();
    service.set(NOTES, 401);
    const page = load();
    expect(await page.read()).toBe('old');
    await settle();
    expect(page.trips).toHaveLength(1);
    const { answers = {} } = page.trips[0] ?? {};
    expect(Object.values(answers)).toEqual(['old', 'another']);
    await settle(LOGIN_AGAIN_MS);
    const again = back({ at: Date.now(), answers });
    const later = other.replace(
      /since=.*/,
      `since=${encodeURIComponent(new Date(Date.now() - 3_600_001).toISOString())}`,
    );
    held = [];
    expect(await Promise.all([again.read(), again.read(later)])).toEqual(['old', 'another']);
    await release();
    expect(again.trips.map((trip) => trip.answers)).toEqual([answers]);
  });

  it('takes no more along than there is room for, and what the page shows before the rest', async () => {
    service.set('/api/v1/first', 'x'.repeat(PACK_LENGTH)).set('/api/v1/people', 'nobody');
    const before = load();
    await Promise.all([before.read('/api/v1/first'), before.read(), before.read('/api/v1/people')]);
    await settle();
    service.set(NOTES, 401);
    const page = load();
    await page.read();
    await settle();
    expect(page.trips[0]?.answers).toEqual({ [whole()]: 'old', [whole('/api/v1/people')]: 'nobody' });
  });

  it.each([401, 403])('leaves nothing for whoever opens the page next, once the service said %i', async (refusal) => {
    const other = `${NOTES}/7`;
    service.set(other, 'another');
    const first = load();
    await Promise.all([first.read(), first.read(other)]);
    await settle();
    expect(kept.names()).toHaveLength(2);
    service.set(NOTES, refusal);
    const second = load();
    await second.read();
    await settle();
    expect(kept.names()).toEqual([]);
    // Another account's login would not help.
    expect(second.left).toHaveLength(refusal === 401 ? 1 : 0);
    await settle(LOGIN_AGAIN_MS);
    service.set(NOTES, 'new');
    expect(await load().read()).toBe('new');
  });

  it('comes back to the address the page was opened with, while the page is still at what it asked for', () => {
    const opened = (): ReturnType<typeof load> => {
      history.replaceState(null, '', '/new#u=https://example.com/');
      const page = load();
      // The app takes the wish it carries out once.
      history.replaceState(null, '', '/new');
      return page;
    };
    expect(opened().answers.address()).toBe(`${location.origin}/new?login=1#u=https://example.com/`);
    const touched = opened();
    touch();
    expect(touched.answers.address()).toBe(`${location.origin}/new?login=1`);
    const long = opened();
    vi.setSystemTime(NOW + 30_000);
    expect(long.answers.address()).toBe(`${location.origin}/new?login=1`);
  });

  it.each([
    ['dialog', 'open', ''],
    ['div', 'role', 'dialog'],
    ['div', 'role', 'alertdialog'],
  ])(
    'is not renewed over a window that the owner opened, but over one that the address opened: %s %s=%s',
    async (tag, name, value) => {
      service.set(NOTES, 401);
      // jsdom knows no popovers.
      const all = document.querySelector.bind(document);
      vi.spyOn(document, 'querySelector').mockImplementation((asked: string) =>
        all(asked.replace(':popover-open,', '')),
      );
      const opened = document.createElement(tag);
      opened.setAttribute(name, value);
      document.body.append(opened);
      const page = load();
      touch();
      expect((await page.through(get(NOTES))).status).toBe(401);
      expect(page.left).toEqual([]);
      const untouched = load();
      void untouched.read();
      await settle();
      expect(untouched.left).toHaveLength(1);
    },
  );

  it('is found by a page that reads nothing by itself', async () => {
    const page = load();
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('no network')));
    await page.answers.renewLogin('/sw.js');
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('// there', { status: 200 })));
    await page.answers.renewLogin('/sw.js');
    expect(page.left).toEqual([]);
    access();
    await page.answers.renewLogin('/sw.js');
    expect(page.left).toEqual([`${location.origin}/?login=1`]);
  });

  it('is not asked for twice in a minute, nor over what the owner is at', async () => {
    service.set(NOTES, 401);
    const first = load();
    void first.read();
    await settle();
    expect(first.left).toHaveLength(1);
    // The login led back here without one.
    const second = load();
    expect((await second.through(get(NOTES))).status).toBe(401);
    expect(second.left).toEqual([]);
    await settle(LOGIN_AGAIN_MS);
    const third = load();
    const field = document.createElement('input');
    document.body.append(field);
    field.dispatchEvent(new Event('input', { bubbles: true }));
    expect((await third.through(get(NOTES))).status).toBe(401);
    expect(third.left).toEqual([]);
  });

  it('waits until somebody looks at the page', async () => {
    service.set(NOTES, 401);
    const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const page = load();
    state.mockReturnValue('hidden');
    vi.setSystemTime(NOW + 30_000);
    expect((await page.through(get(NOTES))).status).toBe(401);
    expect(page.left).toEqual([]);
    state.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(page.left).toHaveLength(1);
  });

  it('is renewed at once by a page that was opened out of sight, as in a new tab', async () => {
    service.set(NOTES, 401);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const page = load();
    void page.read();
    await settle();
    expect(page.left).toHaveLength(1);
  });

  it('is renewed by a page that nobody has seen yet, however late, and a minute after the last time', async () => {
    service.set(NOTES, 401);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const slow = load();
    vi.setSystemTime(NOW + 40_000);
    void slow.read();
    await settle();
    expect(slow.left).toHaveLength(1);
    // Another one is opened in the same minute, and reads only once.
    await settle(20_000);
    const page = load();
    expect((await page.through(get(NOTES))).status).toBe(401);
    await settle(LOGIN_AGAIN_MS - 21_000);
    expect(page.left).toEqual([]);
    await settle(2_000);
    expect(page.left).toHaveLength(1);
  });

  it('is not tried over and over out of sight by a page that comes from there', async () => {
    service.set(NOTES, 401);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    localStorage.setItem('app-login-asked', String(NOW));
    const page = back({});
    expect((await page.through(get(NOTES))).status).toBe(401);
    await settle(2 * LOGIN_AGAIN_MS);
    expect(page.left).toEqual([]);
  });

  it('is not what a network that is away means', async () => {
    service.set(NOTES, 0);
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('no network')));
    const page = load();
    await expect(page.through(get(NOTES))).rejects.toThrow('no network');
    expect(page.left).toEqual([]);
  });
});
