/**
 * planDailyPrune against contracts/backup-retention-v1: on every case Lean exports, each daily copy it would delete must
 * be one the contract lets this cleanup delete (the case's `may_delete` list for DAILY_KEEP). The prune runs once the
 * day's copy completed (current null); a case whose current copy is incomplete is a job still writing it (current set).
 * A case's copy `id` orders the copies, so copy `id` is the daily copy `id` days after 2026-01-01. The registry entry
 * (implementations.json) must state the real keep. Synthetic prefixes only.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'vitest';
import { DAILY_KEEP, DAILY_ROOT, planDailyPrune } from '../src/backup.ts';

interface Case {
  readonly id: number;
  /** [id, day, seq, complete, proven], the current copy first. */
  readonly copies: readonly (readonly [number, number, number, number, number])[];
  readonly may_delete: Readonly<Record<string, readonly number[]>>;
}
interface Cleanup {
  readonly id: string;
  readonly keep: number;
  readonly pins_proven: boolean;
}

const contract = (name: string): unknown =>
  JSON.parse(
    readFileSync(
      decodeURIComponent(new URL(`../../../contracts/backup-retention-v1/${name}`, import.meta.url).pathname),
      'utf8',
    ),
  );
const cases = contract('cases.json') as { contract: string; keeps: number[]; cases: Case[] };
const entry = (contract('implementations.json') as { cleanups: Cleanup[] }).cleanups.find(
  (c) => c.id === 'model-router',
);

const daily = (id: number) =>
  `${DAILY_ROOT}${new Date(Date.UTC(2026, 0, 1) + id * 86_400_000).toISOString().slice(0, 10)}/`;

/** The bucket as planDailyPrune reads it: one delimited listing per root and a head per completion marker. */
function bucket(prefixes: readonly string[], complete: ReadonlySet<string>): R2Bucket {
  return {
    list: ({ prefix }: { prefix: string }) =>
      Promise.resolve({
        objects: [],
        delimitedPrefixes: prefixes.filter((p) => p.startsWith(prefix)),
        truncated: false,
      }),
    head: (key: string) => Promise.resolve(complete.has(key) ? {} : null),
  } as unknown as R2Bucket;
}

test('is registered with its real keep', () => {
  assert.equal(cases.contract, 'backup-retention-v1');
  assert.deepEqual(entry && { keep: entry.keep, pins_proven: entry.pins_proven }, {
    keep: DAILY_KEEP,
    pins_proven: false,
  });
  assert.ok(cases.keeps.includes(DAILY_KEEP));
});

test('would delete only what the contract allows on every case', async () => {
  const wrong: string[] = [];
  for (const scene of cases.cases) {
    const ids = new Map(scene.copies.map(([id]) => [daily(id), id]));
    const complete = new Set(
      scene.copies.filter(([, , , done]) => done === 1).map(([id]) => `${daily(id)}complete.json`),
    );
    const current = scene.copies[0];
    if (current === undefined) throw new Error(`case ${scene.id} has no copies`);
    const doomed = await planDailyPrune(bucket([...ids.keys()], complete), current[3] === 1 ? null : daily(current[0]));
    const allowed = new Set(scene.may_delete[String(DAILY_KEEP)]);
    const outside = doomed.map((prefix) => ids.get(prefix)).filter((id) => id === undefined || !allowed.has(id));
    if (outside.length > 0) wrong.push(`case ${scene.id}: deletes ${outside.join(', ')}`);
  }
  assert.deepEqual(wrong, []);
  assert.ok(cases.cases.length > 400);
});
