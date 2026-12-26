import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Env } from '../src/env.ts';

vi.mock('cloudflare:workers', () => ({ waitUntil: (work: Promise<unknown>) => void work }));

import { perform } from '../src/call.ts';
import { methodNamed } from '../src/catalog.ts';
import { CALL_MS } from '../src/limits.ts';

beforeEach(() => void vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] }));
afterEach(() => void vi.useRealTimers());

/** The reason a program hears a minute after the app was asked and gave `answer`, and how the call was settled. */
async function call(name: string, answer: Promise<Response>) {
  const found = methodNamed(`watch/watch.ui.v1.WatchUiService.${name}`);
  if (found === undefined) throw new Error(`no ${name}`);
  const settled: unknown[] = [];
  const state = {
    admit: () => Promise.resolve({ call: 1 }),
    settle: (end: unknown) => Promise.resolve(void settled.push(end)),
  };
  const app = { fetch: vi.fn(() => answer) };
  const env = { API_STATE: { idFromName: () => 'api-v1', get: () => state }, PROGRAMS_WATCH: app };
  const program = { caller: { id: 'one', digest: 'digest' }, number: 'number-1', body: null, contentType: null };
  const asked = { ...found, ...program, address: '/api/v1/watches' };
  const refused = expect(perform(env as unknown as Env, asked)).rejects.toMatchObject({ reason: 'UNAVAILABLE' });
  while (app.fetch.mock.calls.length === 0) await new Promise((next) => setImmediate(next));
  await vi.advanceTimersByTimeAsync(CALL_MS);
  await refused;
  return settled;
}

it.each([
  ['GetWatch', undefined],
  // The app tells a repeated call from a new one, so it may be made again.
  ['CreateWatch', 'again'],
  ['PreviewWatch', undefined],
])('gives up on a silent app after a minute: %s', async (name, answer) => {
  const settled = await call(name, new Promise(() => undefined));
  expect(settled).toEqual([{ call: 1, status: 503, durationMs: CALL_MS, answer }]);
});

it('gives up on an answer that stops halfway just the same', async () => {
  const settled = await call('CreateWatch', Promise.resolve(new Response(new ReadableStream())));
  expect(settled).toEqual([{ call: 1, status: 200, durationMs: CALL_MS, answer: 'again' }]);
});

it('returns a change only after recording its answer', async () => {
  const found = methodNamed('watch/watch.ui.v1.WatchUiService.CreateWatch');
  if (found === undefined) throw new Error('missing fixture method');
  const writing = Promise.withResolvers<undefined>();
  const saved = Promise.withResolvers<undefined>();
  const state = {
    admit: () => Promise.resolve({ call: 1 }),
    settle: () => {
      writing.resolve(undefined);
      return saved.promise;
    },
  };
  const env = {
    API_STATE: { idFromName: () => 'api-v1', get: () => state },
    PROGRAMS_WATCH: { fetch: () => Promise.resolve(Response.json({})) },
  };
  const pending = perform(env as unknown as Env, {
    ...found,
    caller: { id: 'one', digest: 'digest' },
    number: 'number-1',
    body: null,
    contentType: null,
    address: '/api/v1/watches',
  });
  await writing.promise;
  const first = await Promise.race([
    pending.then(() => 'answered'),
    new Promise<string>((next) =>
      setImmediate(() => {
        next('writing');
      }),
    ),
  ]);
  saved.resolve(undefined);
  expect((await pending).status).toBe(200);
  expect(first).toBe('writing');
});
