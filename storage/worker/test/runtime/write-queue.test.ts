/**
 * The write queue (src/write-queue.ts) in workerd, against a fake Dropbox that refuses commits made at the same time, as
 * Dropbox's folder lock does: copies that start together all land, one commit at a time and few of them, while an
 * application key's requests and answers stay exactly what they were before the queue. Synthetic objects only.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { HASH, harness, ORIGIN } from './harness.ts';

type Harness = Awaited<ReturnType<typeof harness>>;
let current: Harness | undefined;
afterEach(async () => {
  await current?.dispose();
  current = undefined;
});

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

function batch(keys: readonly string[]) {
  const parts = keys.map((key) => ({ key, data: bytes('synthetic ' + key) }));
  const body = new Uint8Array(parts.flatMap((part) => [...part.data]));
  return {
    method: 'POST',
    body,
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(body.byteLength),
      'x-storage-batch': JSON.stringify({
        objects: parts.map(({ key, data }) => ({ key, size_bytes: data.byteLength, content_hash: HASH(data) })),
        content_hash: HASH(body),
      }),
    },
  };
}

interface Recorded {
  /** One readable line a write: the calls Dropbox received for it and the answer the key got. */
  readonly lines: string[];
  /** The same in full: every call's argument, and every answer's status, headers and body. */
  readonly full: unknown[];
}

/** Every kind of write an application key makes, accepted, refused and rate-limited. */
async function applicationSession(active: Harness, key: string): Promise<Recorded> {
  const { provider } = active;
  const recorded: Recorded = { lines: [], full: [] };
  const step = async (name: string, path: string, init: Parameters<Harness['machine']>[2]): Promise<void> => {
    const before = provider.calls.length;
    const response = await active.machine(path, key, init);
    const calls = provider.calls.slice(before);
    const answer = (await response.text()).replace(/"request_id":"[^"]*"/, '');
    const retry = response.headers.get('retry-after');
    recorded.lines.push(
      `${name}: ${calls.map((call) => call.path.replace('/2/files/', '')).join(' ')} -> ${String(response.status)} ` +
        (/"reason":"([A-Z_]+)"/.exec(answer)?.[1] ?? 'ok') +
        (retry === null ? '' : ' after ' + retry),
    );
    recorded.full.push([name, calls, response.status, response.headers.get('etag'), retry, answer]);
  };
  const put = (text: string, condition: Record<string, string>) => ({
    method: 'PUT',
    body: bytes(text),
    headers: { 'content-length': String(bytes(text).byteLength), ...condition },
  });
  await step('create', 'content?key=index.json', put('one', { 'if-none-match': '*' }));
  await step('create again', 'content?key=index.json', put('one', { 'if-none-match': '*' }));
  const revision = provider.files.get('/namespaces/synthetic/index.json')?.revision ?? '';
  await step('replace', 'content?key=index.json', put('two', { 'if-match': `"${revision}"` }));
  await step('replace a stale revision', 'content?key=index.json', put('three', { 'if-match': `"${revision}"` }));
  await step('batch', 'content', batch(['packs/a', 'packs/b']));
  await step('batch again', 'content', batch(['packs/a', 'packs/b']));
  for (const fault of ['start_rate', 'append_rate', 'finish_rate', 'finish_partial'] as const) {
    provider.batchFault = fault;
    await step('batch ' + fault, 'content', batch(['packs/' + fault, 'packs/' + fault + '-2']));
    provider.batchFault = null;
  }
  return recorded;
}

/** The session's lines as recorded on the release before the queue. */
const BEFORE_THE_QUEUE = [
  'create: upload -> 200 ok',
  'create again: upload -> 409 REVISION_CONFLICT',
  'replace: get_metadata upload -> 200 ok',
  'replace a stale revision: get_metadata -> 409 REVISION_CONFLICT',
  'batch: upload_session/start_batch upload_session/append_batch upload_session/finish_batch_v2 -> 200 ok',
  'batch again: upload_session/start_batch upload_session/append_batch upload_session/finish_batch_v2 get_metadata get_metadata -> 200 ok',
  'batch start_rate: upload_session/start_batch -> 429 UNAVAILABLE after 3',
  'batch append_rate: upload_session/start_batch upload_session/append_batch -> 429 UNAVAILABLE after 3',
  'batch finish_rate: upload_session/start_batch upload_session/append_batch upload_session/finish_batch_v2 -> 503 BATCH_INCOMPLETE',
  'batch finish_partial: upload_session/start_batch upload_session/append_batch upload_session/finish_batch_v2 -> 507 INSUFFICIENT_SPACE',
];

const homeCopy = (active: Harness, key: string) =>
  active.backupObjects('allowed', 'create', [key, bytes(key).byteLength, HASH(bytes(key))], bytes(key));

it('leaves every request and answer of an application key as it was, also while the line waits', async () => {
  current = await harness();
  await current.connect();
  const idle = await applicationSession(current, (await current.client('synthetic')).api_key);
  expect(idle.lines).toEqual(BEFORE_THE_QUEUE);
  await current.dispose();

  current = await harness();
  await current.connect();
  const key = (await current.client('synthetic')).api_key;
  current.provider.commitLimit = 0;
  current.provider.commitRetryAfter = 300;
  expect(await homeCopy(current, 'part-1')).toEqual({ error: 'UNAVAILABLE' });
  current.provider.commitLimit = Infinity;
  // The line waits five minutes, so a copy is refused without a call to Dropbox. The key's writes go on.
  const commits = current.provider.commits.length;
  expect(await homeCopy(current, 'part-1')).toEqual({ error: 'UNAVAILABLE' });
  expect(current.provider.commits).toHaveLength(commits);
  expect((await applicationSession(current, key)).full).toEqual(idle.full);
});

it('lands every copy that starts at the same time, one commit at a time beside an application key', async () => {
  const vpsKey = 'sto_' + 'v'.repeat(43);
  current = await harness(false, {
    vpsKey,
    callers: '{"home":"home-copies","mail-hero":"mail-hero-copies"}',
  });
  await current.connect();
  const active = current;
  const { provider } = active;
  const key = (await active.client('synthetic')).api_key;
  provider.commitMs = 20;
  // Dropbox refuses a third commit beside two others: 2026-12-14, when four copies and a key's hourly backup met.
  provider.commitLimit = 2;
  const parts = Array.from({ length: 12 }, (_, index) => `part-${String(index)}`);
  const copies = [
    ...parts.map((part) => homeCopy(active, part)),
    ...parts.map((part) =>
      active.backupObjects('retiring', 'create', [part, bytes(part).byteLength, HASH(bytes(part))], bytes(part)),
    ),
  ];
  const batches = parts.map((part) =>
    active.machine(
      'content',
      vpsKey,
      batch([`backups/2026-12-14T112000Z/${part}`, `backups/2026-12-14T112000Z/${part}-b`]),
    ),
  );
  const direct = async (): Promise<number[]> => {
    const statuses: number[] = [];
    for (const part of parts) statuses.push((await active.machine('content', key, batch(['packs/' + part]))).status);
    return statuses;
  };
  const [copied, batched, written] = await Promise.all([Promise.all(copies), Promise.all(batches), direct()]);

  expect(copied.every((answer) => 'ok' in answer)).toBe(true);
  expect(batched.map((answer) => answer.status)).toEqual(parts.map(() => 200));
  expect(written).toEqual(parts.map(() => 200));
  // Nothing lost, nothing written twice, nothing refused.
  expect(provider.commits.filter((commit) => commit.refused)).toEqual([]);
  expect(provider.files.size).toBe(parts.length * 5);
  const line = provider.commits.filter((commit) => commit.namespace !== 'synthetic');
  expect(provider.commits.length - line.length).toBe(parts.length);
  for (const commit of line) expect(commit.beside.filter((other) => other !== 'synthetic')).toEqual([]);
  // 36 writes waited; what waits at the same time is one commit.
  expect(line.length).toBeLessThan(parts.length);
});

it('lands what waits together also when the one that came first hangs up', async () => {
  const vpsKey = 'sto_' + 'v'.repeat(43);
  current = await harness(false, { vpsKey });
  await current.connect();
  const { provider, runtime } = current;
  provider.commitMs = 300;
  const hangUp = new AbortController();
  const copy = (name: string, signal?: AbortSignal) => {
    const { headers, ...init } = batch([`backups/2026-12-22T112000Z/${name}`]);
    return runtime.dispatchFetch(ORIGIN + '/api/storage/v1/content', {
      ...init,
      headers: { ...headers, authorization: 'Bearer ' + vpsKey },
      ...(signal === undefined ? {} : { signal }),
    });
  };
  const sent = () => provider.calls.filter((call) => call.path.endsWith('append_batch')).length;
  const committing = copy('committing');
  await vi.waitFor(() => {
    expect(provider.commits).toHaveLength(1);
  });
  const gone = copy('gone', hangUp.signal).catch(() => 'hung up');
  await vi.waitFor(() => {
    expect(sent()).toBe(2);
  });
  const beside = copy('beside');
  await vi.waitFor(() => {
    expect(sent()).toBe(3);
  });
  hangUp.abort();
  expect(await gone).toBe('hung up');
  expect([(await committing).status, (await beside).status]).toEqual([200, 200]);
  expect(provider.commits).toHaveLength(2);
  expect((await copy('after')).status).toBe(200);
});
