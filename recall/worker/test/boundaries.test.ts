/** Isolate the surfaces of the Worker that sit outside RecallState. No production bindings. */
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { REQUEST_ID_HEADER, type Env } from '../src/env.ts';
import { handleRequest } from '../src/http.ts';
import { ALARM_BACKLOG_MS } from '../src/limits.ts';
import { serviceRead } from '../src/service.ts';
import { RecallState } from '../src/state.ts';
import { sqlStorage } from './sqlite.ts';

vi.mock('cloudflare:workers', () => {
  class Host {
    readonly ctx: DurableObjectState;
    readonly env: Env;
    constructor(ctx: DurableObjectState, env: Env) {
      this.ctx = ctx;
      this.env = env;
    }
  }
  return { WorkerEntrypoint: Host, DurableObject: Host };
});

const origin = 'https://recall.example.test';
const token = 'recall_export_' + 'E'.repeat(43);
const envWith = (stub: object) =>
  ({
    PUBLIC_HOST: 'recall.example.test',
    EXPORT_ROUTES: 'on',
    EXPORT_TOKEN_SHA256: createHash('sha256').update(token).digest('hex'),
    RECALL: { idFromName: () => 'synthetic', get: () => stub },
    STORE: {},
  }) as unknown as Env;

it('routes the complete machine namespace before owner login and tells machines when the object is down', async () => {
  const env = envWith({ feed: () => Promise.reject(new Error('unavailable')) });
  for (const path of ['/api/machine', '/api/machine/v2/unknown']) {
    const answer = await handleRequest(new Request(origin + path), env);
    expect(answer.status).toBe(404);
  }
  const down = await handleRequest(
    new Request(origin + '/api/machine/v1/changes', { headers: { authorization: 'Bearer ' + token } }),
    env,
  );
  expect(down.status).toBe(503);
  expect(down.headers.get('retry-after')).toBe('60');
});

it('only forwards a new request ID and only for an exact service read path', async () => {
  const forwarded: Request[] = [];
  const env = envWith({
    fetch: (request: Request) => {
      forwarded.push(request);
      return Promise.resolve(Response.json({}));
    },
  });
  const read = (path: string) =>
    serviceRead(
      new Request(origin + '/api/v1/pages/synthetic' + path, {
        headers: { 'x-synthetic': 'ignored', [REQUEST_ID_HEADER]: 'client-id' },
      }),
      env,
    );
  expect((await read('/documents/d/unrelated')).status).toBe(404);
  expect((await read('/documents/d')).status).toBe(200);
  expect(forwarded).toHaveLength(1);
  expect(forwarded[0]?.headers.has('x-synthetic')).toBe(false);
  expect(forwarded[0]?.headers.get(REQUEST_ID_HEADER)).not.toBe('client-id');
  expect(forwarded[0]?.headers.has(REQUEST_ID_HEADER)).toBe(true);
});

it('arms the short backlog alarm after a failed pass', async () => {
  vi.useFakeTimers();
  try {
    const at = Date.UTC(2027, 1, 10, 1);
    vi.setSystemTime(at);
    const sql = sqlStorage(0);
    const setAlarm = vi.fn(() => Promise.resolve());
    const ctx = {
      storage: { sql, transactionSync: <T>(work: () => T) => work(), setAlarm },
      blockConcurrencyWhile: (work: () => Promise<void>) => work(),
    } as unknown as DurableObjectState;
    const worker = new RecallState(ctx, envWith({}));
    vi.spyOn(sql, 'exec').mockImplementationOnce(() => {
      throw new Error('synthetic read failure');
    });
    expect(await worker.step(at)).toMatchObject({ code: 'alarm_failed', next: at + ALARM_BACKLOG_MS });
    expect(setAlarm).toHaveBeenCalledExactlyOnceWith(at + ALARM_BACKLOG_MS);
  } finally {
    vi.useRealTimers();
  }
});
