import { afterEach, describe, expect, it } from 'vitest';
import { HASH, harness, ORIGIN } from './harness.ts';

let current: Awaited<ReturnType<typeof harness>> | undefined;
afterEach(async () => {
  await current?.dispose();
  current = undefined;
});

describe('Storage in workerd with native SQLite', () => {
  it('authenticates before parsing bodies and accepts only separate namespace application keys', async () => {
    current = await harness();
    const unauthorized = await current.machine('stat', null, {
      method: 'POST',
      body: '{',
      headers: { 'content-type': 'application/json' },
    });
    expect(unauthorized.status).toBe(401);
    expect(current.provider.calls).toHaveLength(0);
    const key = await current.client('synthetic');
    await current.owner(key.name, 'DELETE');
    const revoked = await current.machine('stat', key.api_key, {
      method: 'POST',
      body: '{}',
      headers: { 'content-type': 'application/json' },
    });
    expect(revoked.status).toBe(401);
    const listing = await current.owner('clients');
    expect(JSON.stringify(await listing.json())).not.toContain(key.api_key);
  });

  it('reveals a created credential only once and refuses request ID reuse for another namespace', async () => {
    current = await harness();
    const requestId = crypto.randomUUID();
    const input = { label: 'Synthetic', namespace: 'synthetic', access: 'read_only' };
    const created = await current.owner('clients?request_id=' + requestId, 'POST', input);
    const first = await created.json<{ api_key: string; name: string }>();
    expect(first.api_key).toMatch(/^sto_[A-Za-z0-9_-]{43}$/);
    const replayed = await current.owner('clients?request_id=' + requestId, 'POST', input);
    const second = await replayed.json<{ api_key?: string; name: string }>();
    expect(second.name).toBe(first.name);
    expect(second.api_key).toBeUndefined();
    expect(
      (await current.owner('clients?request_id=' + requestId, 'POST', { ...input, namespace: 'other' })).status,
    ).toBe(400);
  });

  it('takes the owner back to the page from Dropbox whatever became of it, with a fixed word and nothing else', async () => {
    current = await harness();
    const active = current;
    const begin = async (): Promise<string> => {
      const answer = await active.owner('dropbox:connect', 'POST', { app_key: 'syntheticappkey' });
      const { authorize_url } = await answer.json<{ authorize_url: string }>();
      return new URL(authorize_url).searchParams.get('state') ?? '';
    };
    const back = async (query: Record<string, string>): Promise<string | null> => {
      const answer = await active.runtime.dispatchFetch(
        `${ORIGIN}/api/dropbox/callback?${new URLSearchParams(query).toString()}`,
        { redirect: 'manual' },
      );
      expect(answer.status).toBe(303);
      return answer.headers.get('location');
    };
    const connected = async () =>
      (await (await active.owner('settings')).json<{ connected?: boolean }>()).connected === true;

    expect(await back({ state: 'made-up', code: 'synthetic-code' })).toBe('/?dropbox=expired#space');
    const refused = { error: 'access_denied', error_description: 'https://elsewhere.example.test/' };
    const first = await begin();
    // Somebody else's address cannot call off what the owner started; the owner's own no does, once.
    expect(await back({ state: 'made-up', ...refused })).toBe('/?dropbox=expired#space');
    expect(await back({ state: first, ...refused })).toBe('/?dropbox=denied#space');
    expect(await back({ state: first, code: 'synthetic-code' })).toBe('/?dropbox=expired#space');
    expect(await back({ state: await begin(), code: 'refused-code' })).toBe('/?dropbox=failed#space');
    expect(await back({ state: await begin(), error: 'server_error' })).toBe('/?dropbox=failed#space');
    expect(await connected()).toBe(false);

    const state = await begin();
    expect(await back({ state, code: 'synthetic-code' })).toBe('/');
    // The same address again, as the browser's back button asks for it.
    expect(await back({ state, code: 'synthetic-code' })).toBe('/');
    expect(await back({ state: 'made-up', ...refused })).toBe('/');
    expect(await connected()).toBe(true);
  });

  it('persists strict conditional files and enforces namespace, readonly, revision and Range boundaries', async () => {
    current = await harness();
    await current.connect();
    const active = current;
    const write = await current.client('synthetic');
    const read = await current.client('synthetic', 'read_only');
    const other = await current.client('other');
    const bytes = new TextEncoder().encode('synthetic-object');
    const put = (token: string, headers: Record<string, string>) =>
      active.machine('content?key=datasets/part.bin', token, {
        method: 'PUT',
        body: bytes,
        headers: { 'content-length': String(bytes.byteLength), 'x-storage-content-hash': HASH(bytes), ...headers },
      });
    const first = await put(write.api_key, { 'if-none-match': '*' });
    expect(first.status).toBe(200);
    const metadata = await first.json<{ revision: string; content_hash: string; size_bytes: number }>();
    expect(metadata.size_bytes).toBe(bytes.byteLength);
    expect(metadata.content_hash).toBe(HASH(bytes));
    const head = await current.machine('content?key=datasets/part.bin', read.api_key, {
      method: 'HEAD',
      headers: { 'if-match': metadata.revision },
    });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe(String(bytes.byteLength));
    expect(head.headers.get('x-storage-content-hash')).toBe(HASH(bytes));
    expect(await head.text()).toBe('');
    expect((await put(write.api_key, { 'if-none-match': '*' })).status).toBe(409);
    expect((await put(write.api_key, { 'if-match': 'stale123' })).status).toBe(409);
    expect((await put(read.api_key, { 'if-match': metadata.revision })).status).toBe(403);
    expect((await current.machine('content?key=datasets/part.bin', other.api_key)).status).toBe(404);
    const partial = await current.machine('content?key=datasets/part.bin', read.api_key, {
      headers: { range: 'bytes=1-3', 'if-match': '"' + metadata.revision + '"' },
    });
    expect(partial.status).toBe(206);
    expect(await partial.text()).toBe('ynt');
    expect(partial.headers.get('content-range')).toBe('bytes 1-3/' + String(bytes.byteLength));
    const unsatisfied = await current.machine('content?key=datasets/part.bin', read.api_key, {
      headers: { range: 'bytes=9999-' },
    });
    expect(unsatisfied.status).toBe(416);
    expect(unsatisfied.headers.get('content-range')).toBe('bytes */' + String(bytes.byteLength));
    const listing = await current.machine('list', write.api_key, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prefix: 'datasets/' }),
    });
    expect(await listing.json()).toMatchObject({
      objects: [{ key: 'datasets/part.bin', revision: metadata.revision }],
      next_cursor: '',
    });
    expect(current.provider.refreshes).toBe(1);
    const disconnected = await current.owner('dropbox:disconnect', 'POST', {});
    expect(disconnected.status).toBe(200);
    expect(current.provider.files.size).toBe(1);
  });

  it('lets an append key create objects and replace only the keys its update patterns match', async () => {
    current = await harness();
    await current.connect();
    const active = current;
    const created = await current.owner('clients?request_id=' + crypto.randomUUID(), 'POST', {
      label: 'Synthetic append',
      namespace: 'synthetic',
      access: 'append',
      update_keys: ['datasets/*latest.json'],
    });
    expect(created.status).toBe(200);
    const key = await created.json<{ api_key: string; access: string; update_keys: string[] }>();
    expect(key).toMatchObject({ access: 'append', update_keys: ['datasets/*latest.json'] });
    const bytes = new TextEncoder().encode('synthetic-object');
    const put = (path: string, headers: Record<string, string>) =>
      active.machine('content?key=' + path, key.api_key, {
        method: 'PUT',
        body: bytes,
        headers: { 'content-length': String(bytes.byteLength), 'x-storage-content-hash': HASH(bytes), ...headers },
      });
    const part = await put('datasets/part.bin', { 'if-none-match': '*' });
    expect(part.status).toBe(200);
    const partRevision = (await part.json<{ revision: string }>()).revision;
    const refused = await put('datasets/part.bin', { 'if-match': partRevision });
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain('WRITE_MODE_NOT_ALLOWED');
    const pointer = await put('datasets/latest.json', { 'if-none-match': '*' });
    const pointerRevision = (await pointer.json<{ revision: string }>()).revision;
    expect((await put('datasets/latest.json', { 'if-match': pointerRevision })).status).toBe(200);
  });

  it('streams a multi-block 8 MiB object and zero-byte object through native FixedLengthStream', async () => {
    current = await harness();
    await current.connect();
    const key = await current.client('synthetic');
    const bytes = new Uint8Array(8 * 1024 * 1024);
    bytes.fill(97, 0, 4 * 1024 * 1024);
    bytes.fill(98, 4 * 1024 * 1024);
    for (const [name, content] of [
      ['multi.bin', bytes],
      ['empty.bin', new Uint8Array()],
    ] as const) {
      const response = await current.machine('content?key=' + name, key.api_key, {
        method: 'PUT',
        body: content,
        headers: {
          'if-none-match': '*',
          'content-length': String(content.byteLength),
          'x-storage-content-hash': HASH(content),
        },
      });
      expect(response.status).toBe(200);
      const metadata = await response.json<{ revision: string; size_bytes: number; content_hash: string }>();
      expect(metadata.size_bytes).toBe(content.byteLength);
      expect(metadata.content_hash).toBe(HASH(content));
      const read = await current.machine('content?key=' + name, key.api_key, {
        headers: { 'if-match': metadata.revision },
      });
      expect(read.status).toBe(200);
      expect(HASH(new Uint8Array(await read.arrayBuffer()))).toBe(HASH(content));
    }
  });

  it('continues signed provider cursors across fresh SQLite DO instances without a page cache', async () => {
    current = await harness();
    await current.connect();
    const active = current;
    const key = await current.client('synthetic', 'read_only');
    const other = await current.client('other');
    const file = (index: number) => ({
      '.tag': 'file',
      path_display: '/namespaces/synthetic/parts/' + String(index),
      rev: 'abc123',
      size: 1,
      content_hash: 'b'.repeat(64),
    });
    current.provider.listPages = [
      { entries: [{ '.tag': 'folder' }], has_more: true, cursor: 'empty-page' },
      {
        entries: [...Array.from({ length: 100 }, (_, index) => file(index)), { '.tag': 'folder' }],
        has_more: true,
        cursor: 'next-provider',
      },
      {
        entries: Array.from({ length: 51 }, (_, index) => file(100 + index)),
        has_more: false,
        cursor: 'done-provider',
      },
    ];
    const list = (cursor: string, pageSize = 100, prefix = 'parts/', token = key.api_key) =>
      active.machine('list', token, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prefix, page_size: pageSize, cursor }),
      });
    const read = async (cursor = '', pageSize = 100) => {
      const response = await list(cursor, pageSize);
      expect(response.status).toBe(200);
      return await response.json<{ objects: { key: string }[]; next_cursor: string }>();
    };
    const empty = await read();
    expect(empty.objects).toEqual([]);
    const first = await read(empty.next_cursor);
    expect(first.objects).toHaveLength(100);
    expect(first.next_cursor.length).toBeLessThan(1024);
    await current.restart();
    const last = await read(first.next_cursor);
    expect(last.objects).toHaveLength(51);
    expect(last.next_cursor).toBe('');
    expect(new Set([...first.objects, ...last.objects].map((object) => object.key)).size).toBe(151);
    const oversized = await list(first.next_cursor, 50);
    expect(oversized.status).toBe(503);
    expect(await oversized.text()).toContain('PROVIDER_RESPONSE_INVALID');
    for (const [prefix, token] of [
      ['other/', key.api_key],
      ['parts/', other.api_key],
    ]) {
      expect((await list(first.next_cursor, 100, prefix, token)).status).toBe(400);
    }
    await current.owner('dropbox:disconnect', 'POST', {});
    expect((await list(first.next_cursor)).status).toBe(400);
  });
});
