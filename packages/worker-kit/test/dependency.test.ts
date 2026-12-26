/** The limit on a dependency's answer (src/dependency.ts). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DependencyTimeout, limited, outbound, within } from '../src/dependency.ts';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it('answers what the call answers, and leaves no timer behind', async () => {
  await expect(within('D1', 5000, Promise.resolve(7))).resolves.toBe(7);
  await expect(within('D1', 5000, Promise.reject(new Error('gone')))).rejects.toThrow('gone');
  expect(vi.getTimerCount()).toBe(0);
});

it('gives up on a call that never answers', async () => {
  const waiting = within('D1', 5000, new Promise(() => undefined));
  const refused = expect(waiting).rejects.toThrow(new DependencyTimeout('D1', 5000));
  await vi.advanceTimersByTimeAsync(5000);
  await refused;
});

it('limits every call of a bucket, which still sees its own `this`', async () => {
  class Bucket {
    readonly name = 'evidence';
    get(key: string): Promise<string> {
      return key === 'silent' ? new Promise(() => undefined) : Promise.resolve(`${this.name}/${key}`);
    }
  }
  const bucket = limited('R2', new Bucket(), 5000);
  expect(bucket.name).toBe('evidence');
  await expect(bucket.get('page')).resolves.toBe('evidence/page');
  const refused = expect(bucket.get('silent')).rejects.toThrow(new DependencyTimeout('R2', 5000));
  await vi.advanceTimersByTimeAsync(5000);
  await refused;
});

/** What `dripping` was asked: Node forgets a Request nobody holds, and its signal with it. */
const asked: Request[] = [];
/** Another Worker whose answer begins at once and never ends, unless its caller leaves. */
const dripping = {
  fetch: (sent: Request): Promise<Response> => {
    asked.push(sent);
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{'));
        sent.signal.addEventListener('abort', () => {
          controller.error(sent.signal.reason);
        });
      },
    });
    return Promise.resolve(new Response(body));
  },
};

describe.each([
  ['a limited binding', () => limited('Tasks', dripping, 40)],
  ['outbound', () => outbound('Tasks', dripping, { attemptMs: 40, deadlineMs: 2000, attempts: 3 })],
])('an answer that begins and never ends, through %s', (_name, make) => {
  beforeEach(() => vi.useRealTimers());

  it('ends within the limit as well', async () => {
    const answer = await make().fetch(new Request('https://tasks.test/x'));
    expect(answer.status).toBe(200);
    await expect(answer.text()).rejects.toMatchObject({ name: 'TimeoutError' });
  });
});

describe('outbound', () => {
  const limits = { attemptMs: 40, deadlineMs: 2000, attempts: 3 };
  const request = (method = 'GET') => new Request('https://storage.test/x', { method });
  const silent = (sent: Request): Promise<Response> =>
    new Promise((_, reject) => {
      sent.signal.addEventListener('abort', () => {
        reject(new Error('aborted'));
      });
    });

  beforeEach(() => vi.useRealTimers());

  it('returns a refusal without retrying even on a repeatable read', async () => {
    const upstream = vi.fn(() => Promise.resolve(new Response('refused', { status: 403 })));
    const answer = await outbound('Storage', { fetch: upstream }, limits).fetch(request());
    expect([answer.status, await answer.text(), upstream.mock.calls.length]).toEqual([403, 'refused', 1]);
  });

  it('asks again after a silent attempt and a 503, and answers the first real answer', async () => {
    const upstream = vi
      .fn<(sent: Request) => Promise<Response>>()
      .mockImplementationOnce(silent)
      .mockResolvedValueOnce(new Response(null, { status: 503, headers: { 'retry-after': '0' } }))
      .mockResolvedValueOnce(new Response('ok'));
    const answer = await outbound('Storage', { fetch: upstream }, limits).fetch(request());
    expect([answer.status, await answer.text(), upstream.mock.calls.length]).toEqual([200, 'ok', 3]);
  });

  it('sends a write once, unless its caller says it may run twice', async () => {
    const upstream = vi.fn(() => Promise.resolve(new Response(null, { status: 503 })));
    const storage = outbound('Storage', { fetch: upstream }, limits);
    expect((await storage.fetch(request('POST'))).status).toBe(503);
    expect(upstream).toHaveBeenCalledTimes(1);
    await outbound('Storage', { fetch: upstream }, limits, { repeatable: () => true }).fetch(request('POST'));
    expect(upstream).toHaveBeenCalledTimes(4);
  });

  it('gives up at the deadline, whatever is left of the attempts', async () => {
    const upstream = vi.fn(silent);
    const storage = outbound('Storage', { fetch: upstream }, { ...limits, deadlineMs: 60 });
    await expect(storage.fetch(request())).rejects.toThrow();
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it('ends with the request it was made for, and does not ask again', async () => {
    const caller = new AbortController();
    const upstream = vi.fn(silent);
    const storage = outbound('Storage', { fetch: upstream }, { attemptMs: 60_000, deadlineMs: 60_000, attempts: 3 });
    const answer = storage.fetch(new Request('https://storage.test/x', { signal: caller.signal }));
    caller.abort();
    await expect(answer).rejects.toThrow('aborted');
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it('hands each attempt to `send`, which may add a header', async () => {
    const upstream = vi.fn((sent: Request) => Promise.resolve(new Response(sent.headers.get('traceparent'))));
    const traced = outbound('Storage', { fetch: upstream }, limits, {
      send: (sent, call) => call(new Request(sent, { headers: { traceparent: 'here' } })),
    });
    expect(await (await traced.fetch(request())).text()).toBe('here');
  });
});
