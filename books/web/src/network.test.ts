import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HttpCall } from '@ziyixi/proto/http-client';
import { Network, type State } from './network.ts';
import { withCaches } from './test/caches.ts';
import { serve } from './test/server.ts';

const SHELF = '/api/v1/shelf';
const call = (url: string, httpMethod = 'GET'): HttpCall => ({ url, httpMethod }) as HttpCall;
const gone = (): Promise<Response> => Promise.reject(new TypeError('no network'));

let network: Network;
let states: State[];

beforeEach(() => {
  vi.setSystemTime(Date.UTC(2026, 11, 22, 18));
  withCaches();
  network = new Network();
  states = [];
  network.onChange = () => states.push(network.state);
});

/** Asks for `url` while the service gives `answer`. */
const ask = async (answer: () => Promise<Response>, url = SHELF): Promise<unknown> =>
  (await network.lasting(answer)(call(url))).json();
const says =
  (value: unknown, status = 200) =>
  (): Promise<Response> =>
    Promise.resolve(Response.json(value, { status }));

describe('the last answer', () => {
  it('stands in while no answer comes, and goes when one does', async () => {
    serve({});
    expect(await ask(says('today'))).toBe('today');
    expect(await ask(gone)).toBe('today');
    expect(await ask(says('busy', 503))).toBe('today');
    expect(await ask(says('tomorrow'))).toBe('tomorrow');
    expect(states).toEqual(['away', 'here']);
    expect(await ask(gone)).toBe('tomorrow');
  });

  it('of the reading days stands in for the days of another month', async () => {
    serve({});
    await ask(says('days'), `${SHELF}:queryReadingDays?start_day=2026-11-23`);
    expect(await ask(gone, `${SHELF}:queryReadingDays?start_day=2026-11-24`)).toBe('days');
  });

  it('is not there yet: the failure is what it was', async () => {
    serve({});
    await expect(ask(gone)).rejects.toThrow('no network');
    expect(await ask(says('restoring', 503))).toBe('restoring');
  });

  it('is kept of nothing else, and a refusal is no answer to keep', async () => {
    serve({});
    await ask(says('one'), '/api/v1/books/b-1/reading');
    await expect(ask(gone, '/api/v1/books/b-1/reading')).rejects.toThrow('no network');
    await expect(network.lasting(gone)(call(SHELF, 'PATCH'))).rejects.toThrow('no network');
    expect(network.state).toBe('here');
    await ask(says('today'));
    expect(await ask(says('no', 404))).toBe('no');
    expect(await ask(gone)).toBe('today');
  });
});

describe('an answer that does not come', () => {
  const PATIENCE = 3000;
  const hanging = (): { answer: () => Promise<Response>; come: (value: unknown) => void } => {
    let give: (response: Response) => void = () => undefined;
    const answer = new Promise<Response>((resolve) => (give = resolve));
    return { answer: () => answer, come: (value) => give(Response.json(value)) };
  };

  beforeEach(() => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 22, 18) });
    serve({});
  });
  afterEach(() => vi.useRealTimers());

  it('is waited for no longer than a few seconds, and shown when it comes', async () => {
    await ask(says('today'));
    const late = vi.fn();
    network.onLate = late;
    const { answer, come } = hanging();
    const asked = ask(answer);
    await vi.advanceTimersByTimeAsync(PATIENCE);
    expect(await asked).toBe('today');
    expect(network.state).toBe('away');
    come('tomorrow');
    await vi.advanceTimersByTimeAsync(0);
    expect(late).toHaveBeenCalledExactlyOnceWith(SHELF);
    expect(network.state).toBe('here');
    // It is there without another call, once.
    expect(await ask(gone)).toBe('tomorrow');
    expect(await ask(says('the day after'))).toBe('the day after');
  });

  it('counts as none when it stops in the middle', async () => {
    await ask(says('today'));
    const body = new ReadableStream({ start: (stream) => stream.enqueue(new TextEncoder().encode('"to')) });
    const asked = ask(() => Promise.resolve(new Response(body)));
    await vi.advanceTimersByTimeAsync(PATIENCE);
    expect(await asked).toBe('today');
  });

  it('is asked for anew when the page changed something meanwhile, and dropped for a newer one', async () => {
    await ask(says('today'));
    const late = vi.fn();
    network.onLate = late;
    const [first, second] = [hanging(), hanging()];
    const asked = Promise.all([ask(first.answer), ask(second.answer)]);
    await vi.advanceTimersByTimeAsync(PATIENCE);
    await asked;
    await network.lasting(says('changed'))(call(SHELF, 'PATCH'));
    second.come('newer');
    await vi.advanceTimersByTimeAsync(0);
    first.come('older');
    await vi.advanceTimersByTimeAsync(0);
    expect(late).toHaveBeenCalledOnce();
    expect(await ask(says('newest'))).toBe('newest');
    expect(await ask(gone)).toBe('newest');
  });

  it('is waited for while there is nothing to show instead', async () => {
    const { answer, come } = hanging();
    const asked = ask(answer);
    await vi.advanceTimersByTimeAsync(20 * PATIENCE);
    come('first');
    expect(await asked).toBe('first');
  });
});

describe('the login', () => {
  it('ran out when the address leads somewhere else, or the service says so', async () => {
    const elsewhere = new Response(null);
    Object.defineProperty(elsewhere, 'type', { value: 'opaqueredirect' });
    elsewhere.clone = () => elsewhere;
    serve({ [`GET ${SHELF}`]: elsewhere });
    await ask(says('today'));
    expect(await ask(gone)).toBe('today');
    expect(network.state).toBe('login');
    await ask(says('today'));
    expect(await ask(says('who are you', 401))).toBe('today');
    expect(states).toEqual(['login', 'here', 'login']);
  });

  it('is renewed at an address the network answers, and not again and again', () => {
    const left: string[] = [];
    network.leave = (address) => left.push(address);
    network.login();
    network.login();
    expect(left).toEqual([`${location.origin}/?login=1`]);
    network.login(true);
    vi.setSystemTime(Date.now() + 120_000);
    network.login();
    expect(left).toHaveLength(3);
  });
});
