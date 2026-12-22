/** What a mocked dependency does on the wire, for each action. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ObjectStoreService } from '@ziyixi/proto/storage/objects/v1/objects_pb';
import {
  blackhole,
  crash,
  cutAfter,
  delay,
  garbage,
  replyError,
  replyHttp,
  reply,
  resetConnection,
  trickle,
} from '../src/actions.ts';
import { HttpFake } from '../src/http-fake.ts';
import { expectCall, Mocks } from '../src/mock.ts';

describe('an HTTP fake', { concurrent: false }, () => {
  let mocks: Mocks;
  let fake: HttpFake;
  let crashes: number;

  beforeEach(async () => {
    mocks = new Mocks();
    crashes = 0;
    const crashed = (): Promise<void> => {
      crashes += 1;
      return Promise.resolve();
    };
    fake = new HttpFake('storage', { mocks, crash: crashed });
    await fake.listen();
  });
  afterEach(() => fake.close());

  const get = (path: string, waitMs = 5000) => fetch(fake.origin + path, { signal: AbortSignal.timeout(waitMs) });

  it('answers a route, an error as our services write it, and any HTTP status', async () => {
    const files = fake.route('GET', '/files/*');
    expectCall(files, { query: { v: '1' } })
      .willOnce(reply({ body: 'one', headers: { etag: 'x' } }))
      .willOnce(replyError('NOT_FOUND', 'FILE_NOT_FOUND'))
      .willOnce(replyHttp(502, 'proxy'))
      .willOnce(garbage());
    const first = await get('/files/a?v=1');
    expect([first.status, first.headers.get('etag'), await first.text()]).toEqual([200, 'x', 'one']);
    const missing = await get('/files/a?v=1');
    expect(await missing.json()).toMatchObject({
      error: { code: 404, status: 'NOT_FOUND', details: [{ reason: 'FILE_NOT_FOUND' }] },
    });
    expect((await get('/files/a?v=1')).status).toBe(502);
    expect(await (await get('/files/a?v=1')).text()).toContain('<html>');
    mocks.verify();
  });

  it('keeps a black hole open until the caller gives up, and says how long that took', async () => {
    const files = fake.route('GET', '/files/a');
    expectCall(files).willOnce(blackhole());
    await expect(get('/files/a', 60)).rejects.toThrow();
    expect(await files.abandoned()).toBeGreaterThan(0);
  });

  it('resets, cuts and delays', async () => {
    expectCall(fake.route('GET', '/files/a'))
      .willOnce(resetConnection())
      .willOnce(cutAfter(2, reply({ body: 'whole' })))
      .willOnce(delay(40, reply({ body: 'late' })));
    await expect(get('/files/a')).rejects.toThrow();
    const cut = await get('/files/a');
    expect(cut.headers.get('content-length')).toBe('5');
    await expect(cut.text()).rejects.toThrow();
    const started = performance.now();
    expect(await (await get('/files/a')).text()).toBe('late');
    expect(performance.now() - started).toBeGreaterThan(0);
  });

  it('lets an answer trickle in without an end, until the caller gives up', async () => {
    const files = fake.route('GET', '/files/a');
    expectCall(files)
      .willOnce(trickle(reply({ body: 'ab', headers: { 'content-length': '2' } })))
      .willOnce(trickle());
    const answer = await get('/files/a');
    expect(answer.headers.get('content-length')).toBeNull();
    let text = '';
    for await (const piece of answer.body ?? []) {
      text += new TextDecoder().decode(piece as Uint8Array);
      if (text.length > 3) break;
    }
    expect(text).toMatch(/^ab\n\n/);
    expect(await files.abandoned()).toBeGreaterThan(0);
    const json = await get('/files/a', 400);
    expect([json.status, json.headers.get('content-type')]).toEqual([200, 'application/json']);
    await expect(json.text()).rejects.toThrow();
  });

  it('ends the service instead of answering a crash', async () => {
    expectCall(fake.route('GET', '/files/a')).willOnce(crash());
    await expect(get('/files/a', 60)).rejects.toThrow();
    expect(crashes).toBe(1);
  });

  it('refuses connections once it is taken down', async () => {
    await fake.close();
    await expect(get('/files/a')).rejects.toThrow();
  });

  it('serves a proto service from its messages, and refuses a request its contract refuses', async () => {
    const store = fake.service(ObjectStoreService);
    const list = (body: string) =>
      fetch(`${fake.origin}/api/storage/v1/list`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
    // Mocked twice, as by a helper and by the test: one set of mocks.
    expect(fake.service(ObjectStoreService)).toBe(store);
    expectCall(store.listObjects, { pageSize: 2 }).willOnce(reply({ nextCursor: 'more' }));
    expect(await (await list('{"page_size":2}')).json()).toMatchObject({ next_cursor: 'more' });
    mocks.verify();
    expect((await list('{"unknown_field":2}')).status).toBe(400);
    expect(() => {
      mocks.verify();
    }).toThrow('storage: the contract refuses POST /api/storage/v1/list as it was sent');
  });
});
