/**
 * applyRetention against contracts/backup-retention-v1: on every case Lean exports, each backup it deletes must be one
 * the contract lets this cleanup delete (the case's `may_delete` list for BACKUP_KEEP; `may_delete_pinned` once the
 * cleanup pins the drill-proven copy). The registry entry (implementations.json) must state the kit's real keep.
 * Synthetic objects only.
 */
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { applyRetention, BACKUP_KEEP, BACKUP_ROOT, MANIFEST } from '../src/index.ts';
import { Bucket } from './helpers.ts';

interface Case {
  readonly id: number;
  readonly current: number;
  /** [id, day, seq, complete, proven], the current copy first. */
  readonly copies: readonly (readonly [number, number, number, number, number])[];
  readonly may_delete: Readonly<Record<string, readonly number[]>>;
  readonly may_delete_pinned: Readonly<Record<string, readonly number[]>>;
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
const entry = (contract('implementations.json') as { cleanups: Cleanup[] }).cleanups.find((c) => c.id === 'backup-kit');

const pad = (n: number) => String(n).padStart(2, '0');
/** A copy's prefix: day `day` after 2026-01-01, its `seq`-th job that day. */
function prefix(day: number, seq: number): string {
  const date = new Date(Date.UTC(2026, 0, 1) + day * 86_400_000);
  return `${BACKUP_ROOT}${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}T${pad(5 + seq)}2300Z/`;
}

it('is registered with its real keep', () => {
  expect(cases.contract).toBe('backup-retention-v1');
  expect(entry).toMatchObject({ keep: BACKUP_KEEP, pins_proven: false });
  expect(cases.keeps).toContain(BACKUP_KEEP);
});

it('deletes only what the contract allows on every case', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const wrong: string[] = [];
  for (const scene of cases.cases) {
    const bucket = new Bucket();
    const ids = new Map<string, number>();
    for (const [id, day, seq, complete] of scene.copies) {
      const at = prefix(day, seq);
      ids.set(at, id);
      await bucket.put(`${at}tables/a/00001.ndjson.gz`, 'x');
      if (complete === 1) await bucket.put(at + MANIFEST, '{}');
    }
    const current = scene.copies[0];
    if (current === undefined) throw new Error(`case ${scene.id} has no copies`);
    await applyRetention(bucket.bucket, prefix(current[1], current[2]), BACKUP_KEEP);
    const left = new Set(
      [...bucket.objects.keys()].map((key) => key.slice(0, key.indexOf('/', BACKUP_ROOT.length) + 1)),
    );
    const allowed = new Set((entry?.pins_proven ? scene.may_delete_pinned : scene.may_delete)[String(BACKUP_KEEP)]);
    const deleted = [...ids].filter(([at]) => !left.has(at)).map(([, id]) => id);
    const outside = deleted.filter((id) => !allowed.has(id));
    if (outside.length > 0) wrong.push(`case ${scene.id}: deleted ${outside.join(', ')}`);
  }
  expect(wrong).toEqual([]);
  expect(cases.cases.length).toBeGreaterThan(400);
});
