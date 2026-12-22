/** A Storage that never answers (src/limits.ts): the step fails after CALL_MS and is tried again, never held open. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { COPY_KEY, RETRY_MS, runCopy, type BackupObjects, type CopyDeps, type CopyState } from '../src/index.ts';
import { CALL_MS } from '../src/limits.ts';
import { MemoryKv } from '../src/testing.ts';
import { MemoryBucket, putBackup, source } from './helpers.ts';

const PREFIX = 'backups/2026-11-28T100000Z/';
const NOW = Date.parse('2026-11-28T10:00:00Z');
const never = (): Promise<never> => new Promise(() => undefined);
const silent: BackupObjects = { create: never, stat: never, list: never };

// The rest of a step (R2, hashing) runs in real time; only the limit's own timer is pushed on.
beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
afterEach(() => vi.useRealTimers());

it('fails a step Storage does not answer, and tries it again a minute later', async () => {
  const bucket = new MemoryBucket();
  putBackup(bucket, PREFIX, [10]);
  const kv = new MemoryKv();
  const newest = { prefix: PREFIX, backup_at: NOW };
  const deps: CopyDeps = { kv, copies: silent, source: source(bucket), newest };
  const due = await runCopy(deps, NOW);
  const step = runCopy(deps, due);
  while (vi.getTimerCount() === 0) await new Promise(setImmediate);
  vi.advanceTimersByTime(CALL_MS);
  await expect(step).resolves.toBe(due + RETRY_MS);
  expect(kv.get<CopyState>(COPY_KEY)?.job).toMatchObject({ errors: 1, offset: 0 });
  expect(vi.getTimerCount()).toBe(0);
});
