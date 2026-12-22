import type { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it } from 'vitest';
import { harness } from './harness.ts';

interface Totals {
  readonly object_count?: number;
  readonly total_bytes?: number;
  readonly recent_object_count?: number;
  readonly recent_bytes?: number;
}
interface Scan extends Totals {
  readonly state: string;
  readonly start_time: string;
  readonly end_time?: string;
  readonly page_count?: number;
  readonly run_count?: number;
  readonly namespaces?: readonly (Totals & {
    readonly namespace: string;
    readonly folders?: readonly (Totals & { readonly folder?: string })[];
  })[];
}
interface Overview {
  readonly settings: { readonly last_provider_error?: string };
  readonly object_scan?: Scan;
}

let current: Awaited<ReturnType<typeof harness>> | undefined;
afterEach(async () => {
  await current?.dispose();
  current = undefined;
});

/** The overview once its scan is as `done` says, or as it stands after ten seconds. */
async function settled(done: (scan: Scan | undefined) => boolean): Promise<Overview | undefined> {
  let overview: Overview | undefined;
  for (let attempt = 0; attempt < 200; attempt++) {
    overview = await (await current?.owner('overview'))?.json<Overview>();
    if (done(overview?.object_scan)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return overview;
}

it('counts every namespace in a Durable Object alarm and changes no file', async () => {
  current = await harness();
  await current.connect();
  const recent = new Date().toISOString();
  let total = 0;
  let sealed = 0;
  for (let index = 0; index < 2400; index++) {
    const block = index % 3 === 0;
    const path = '/namespaces/alpha/' + (block ? 'blocks/sealed/' : 'tables/') + String(index).padStart(5, '0');
    current.provider.files.set(path, {
      bytes: new Uint8Array(index % 7),
      revision: 'rev' + String(index),
      ...(block ? { modified: recent } : {}),
    });
    total += index % 7;
    if (block) sealed += index % 7;
  }
  current.provider.files.set('/namespaces/beta/one.bin', { bytes: new Uint8Array(9), revision: 'revb' });
  const before = current.provider.calls.length;

  const started = await current.owner('objectScan:start', 'POST', {});
  expect(started.status).toBe(200);
  expect(await started.json<Scan>()).toMatchObject({ state: 'running' });
  const overview = await settled((scan) => scan !== undefined && scan.state !== 'running');
  expect(overview?.object_scan).toMatchObject({
    state: 'succeeded',
    page_count: 3,
    run_count: 1,
    object_count: 2401,
    total_bytes: total + 9,
  });
  expect(overview?.object_scan?.namespaces).toEqual([
    {
      namespace: 'alpha',
      object_count: 2400,
      total_bytes: total,
      recent_object_count: 800,
      recent_bytes: sealed,
      folders: [
        { folder: 'tables', object_count: 1600, total_bytes: total - sealed },
        { folder: 'blocks', object_count: 800, total_bytes: sealed, recent_object_count: 800, recent_bytes: sealed },
      ],
    },
    { namespace: 'beta', object_count: 1, total_bytes: 9, folders: [{ object_count: 1, total_bytes: 9 }] },
  ]);
  // Only listings: the scan never writes, moves or deletes a file.
  expect(current.provider.calls.slice(before).map((call) => call.path)).toEqual([
    '/2/files/list_folder',
    '/2/files/list_folder/continue',
    '/2/files/list_folder/continue',
  ]);
  expect(current.provider.files.size).toBe(2401);
  expect(overview?.settings.last_provider_error).toBeUndefined();
  // A scan needs the connection, and a removed connection forgets its scan.
  expect((await current.owner('dropbox:disconnect', 'POST', {})).status).toBe(200);
  expect(await (await current.owner('overview')).json<Overview>()).not.toHaveProperty('object_scan');
  expect((await current.owner('objectScan:start', 'POST', {})).status).toBe(400);
});

it('repeats by itself once the totals are six days old', async () => {
  current = await harness();
  await current.connect();
  current.provider.files.set('/namespaces/alpha/one.bin', { bytes: new Uint8Array(5), revision: 'reva' });
  // A new connection has no scan yet: its first waits an hour.
  expect(await (await current.owner('overview')).json<Overview>()).not.toHaveProperty('object_scan');
  const day = 86_400_000;
  /** Moves the connection and the totals' last reconcile back in time. */
  const age = (days: number) => (database: DatabaseSync) => {
    const write = database.prepare('INSERT OR REPLACE INTO metadata(key, value) VALUES (?, ?)');
    const row = database.prepare("SELECT value FROM metadata WHERE key = 'connection'").get();
    const connection = JSON.parse(String(row?.value)) as Record<string, unknown>;
    write.run('connection', JSON.stringify({ ...connection, connectTime: Date.now() - 30 * day }));
    write.run('quota_reconciled', JSON.stringify(Date.now() - days * day));
  };
  await current.restart(age(5));
  expect(await (await current.owner('overview')).json<Overview>()).not.toHaveProperty('object_scan');
  await current.restart(age(6));
  const overview = await settled((scan) => scan !== undefined && scan.state !== 'running');
  expect(overview?.object_scan).toMatchObject({ state: 'succeeded', object_count: 1, total_bytes: 5 });
  // Done, it waits for its next turn; the listing was one page.
  expect(current.provider.calls.map((call) => call.path)).toEqual(['/2/files/list_folder']);
});
