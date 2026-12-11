/**
 * The links app's second copy (src/second-copy.ts) from the LinksBackup object's real Alarm in workerd, through a real
 * service binding with the links app's props into a fake BackupObjects entrypoint: Home's status starts the first
 * backup, its steps brought forward; nothing is copied while the job runs; then its parts in the manifest's order and
 * the manifest last, byte for byte, at most OBJECTS_PER_STEP an Alarm; Ops reports the copy. Without the binding the
 * Alarm reads nothing more and nothing is reported. test/second-copy.test.ts covers the failure paths in Node.
 * Synthetic rows only.
 */
import { OBJECTS_PER_STEP } from '@ziyixi/backup-copy';
import type { FakeState } from '@ziyixi/backup-copy/testing';
import { afterEach, expect, it } from 'vitest';
import { LATEST, MANIFEST, STATE, type BackupState } from '../../src/backup-runner.ts';
import { startHarness, type Harness } from './harness.ts';

const PROPS = { app: 'links', namespace: 'links-copies' };
const harnesses: Harness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((h) => h.dispose()));
});

/** `count` links, each with three revisions: more rows than one step exports, so the backup has many parts. */
async function seed(h: Harness, count: number): Promise<void> {
  const now = Date.now();
  const rows = Array.from({ length: count }, (_, n) => ({
    k: `key-${String(n).padStart(4, '0')}`,
    t: `https://example.com/a/fairly/long/path/to/some/document/${String(n)}?with=query&and=more#section`,
    d: `A synthetic description of link ${String(n)}, about as long as a real one gets in a launcher list.`,
  }));
  await h.sql(
    `INSERT INTO links (key, target, path_mode, visibility, description, tags, expire_time, create_time, update_time, delete_time, purge_time, revision, revision_time, etag)
     SELECT j.value->>'k', j.value->>'t', 'append', 'public', j.value->>'d', '[]', NULL, ?, ?, NULL, NULL, 1, ?, 'etag' FROM json_each(?) AS j`,
    now,
    now,
    now,
    JSON.stringify(rows),
  );
  await h.sql(
    `INSERT INTO link_revisions (key, revision, create_time, target, path_mode, visibility, description, tags, expire_time)
     SELECT l.key, r.value, l.create_time, l.target, l.path_mode, l.visibility, l.description, l.tags, l.expire_time
     FROM links l, json_each('[1,2,3]') r`,
  );
}

async function state(h: Harness): Promise<BackupState> {
  const object = await (await h.mf.getR2Bucket('BACKUPS', 'links')).get(STATE);
  return (await object?.json()) as BackupState;
}
async function creates(h: Harness): Promise<FakeState['calls']> {
  return (await (await h.storage('/state')).json<FakeState>()).calls.filter((call) => call.method === 'create');
}
async function opsStatus(
  h: Harness,
): Promise<{ counters: Record<string, number>; signals: { code: string }[]; last_backup_at: string | null }> {
  const answer = await h.ops('status');
  if (!('ok' in answer)) throw new Error(`status: ${answer.error}`);
  return answer.ok as { counters: Record<string, number>; signals: { code: string }[]; last_backup_at: string | null };
}

/** Home's status starts the first backup; each step is brought forward until the job ends; answers the Alarm runs. */
async function backup(h: Harness): Promise<number> {
  await opsStatus(h);
  let run = await h.alarmRun(1);
  let runs = 1;
  while (run.step !== 'finish') {
    expect(runs).toBeLessThan(80);
    await h.arm(true);
    run = await h.alarmRun(++runs);
  }
  return runs;
}

it('copies the backup after its job, its parts in order and its manifest last, a bounded number an Alarm', async () => {
  const h = await startHarness({ backups: true, copies: true });
  harnesses.push(h);
  await seed(h, 3000);
  let runs = await backup(h);
  // Every step of the job, its last one included, created nothing.
  expect(await creates(h)).toEqual([]);
  const done = await state(h);
  // The copy's steps come a second apart from the Alarm itself.
  const perRun: number[] = [];
  for (let copied = false; !copied;) {
    expect(runs).toBeLessThan(120);
    const before = (await creates(h)).length;
    await h.alarmRun(++runs);
    perRun.push((await creates(h)).length - before);
    copied = (await opsStatus(h)).counters.second_copy_at_ms !== undefined;
  }
  const bucket = await h.mf.getR2Bucket('BACKUPS', 'links');
  const latest = (await (await bucket.get(LATEST))?.json()) as { key: string };
  expect(latest.key).toBe(done.last_key);
  const manifest = (await (await bucket.get(latest.key + MANIFEST))?.json()) as {
    links: { tables: { parts: { key: string }[] }[] };
  };
  const expected = [
    ...manifest.links.tables.flatMap((table) => table.parts.map((part) => part.key)),
    latest.key + MANIFEST,
  ];
  expect(expected.length).toBeGreaterThan(OBJECTS_PER_STEP);
  const calls = await creates(h);
  expect(calls.map((call) => call.key)).toEqual(expected);
  expect(new Set(calls.map((call) => JSON.stringify(call.props)))).toEqual(new Set([JSON.stringify(PROPS)]));
  expect(Math.max(...perRun)).toBeLessThanOrEqual(OBJECTS_PER_STEP);
  for (const key of expected) {
    const stored = new Uint8Array((await (await bucket.get(key))?.arrayBuffer()) ?? new ArrayBuffer(0));
    expect(
      new Uint8Array(await (await h.storage(`/object?key=${encodeURIComponent(key)}`)).arrayBuffer()),
      key,
    ).toEqual(stored);
  }
  const status = await opsStatus(h);
  expect(status.counters.second_copy_backup_at_ms).toBe(done.last_backup_at);
  expect(status.signals.map((signal) => signal.code).filter((code) => code.startsWith('second_copy'))).toEqual([]);
  // Then the Alarm sleeps until the next daily slot.
  const last = await h.alarmRun(runs);
  expect(last.next).toBe(done.next_run);
}, 240_000);

it('without the binding the Alarm reads nothing more and Ops hears nothing of a copy', async () => {
  const h = await startHarness({ backups: true });
  harnesses.push(h);
  await seed(h, 10);
  await backup(h);
  const status = await opsStatus(h);
  expect(status.last_backup_at).not.toBeNull();
  expect(Object.keys(status.counters).filter((name) => name.startsWith('second_copy'))).toEqual([]);
  expect(status.signals.map((signal) => signal.code).filter((code) => code.startsWith('second_copy'))).toEqual([]);
}, 240_000);
