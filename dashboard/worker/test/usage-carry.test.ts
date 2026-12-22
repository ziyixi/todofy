import { describe, expect, it } from 'vitest';
import type { QuotaRow } from '../src/api-types.ts';
import { NO_USAGE, type UsageDoc } from '../src/docs.ts';
import { keepStorage } from '../src/usage-carry.ts';
import { parseUsage, type UsageData } from '../src/usage.ts';
import { REALISTIC_USAGE, SYNTHETIC_D1, graphqlBody, type SyntheticUsage } from './graphql-fixture.ts';

const EVENING = Date.parse('2026-09-28T23:50:00Z');
const NIGHT = Date.parse('2026-09-29T00:20:00Z');
const LATER = Date.parse('2026-09-29T05:10:00Z');

/** What Cloudflare answers in a UTC day's first hours: no storage row yet. */
const NO_STORAGE: SyntheticUsage = { ...REALISTIC_USAGE, d1Sizes: [], doStoredBytes: [], r2Storage: [] };
const FULL: SyntheticUsage = { ...REALISTIC_USAGE, doStoredBytes: [12_400_000] };

function read(usage: SyntheticUsage, now: number): UsageData {
  const data = parseUsage(graphqlBody(usage), now);
  if (data === null) throw new Error('the synthetic answer does not parse');
  return data;
}

/** The document a tick stores for `data`. */
const stored = (data: UsageData, now: number): UsageDoc => ({ ...NO_USAGE, ...data, fetched_at: now });

function row(rows: readonly QuotaRow[], id: QuotaRow['id']): QuotaRow {
  const found = rows.find((item) => item.id === id);
  if (found === undefined) throw new Error(`missing ${id}`);
  return found;
}

describe('keepStorage', () => {
  const evening = read(FULL, EVENING);
  const night = keepStorage(read(NO_STORAGE, NIGHT), stored(evening, EVENING));

  it('keeps every storage reading the new answer lacks, on both plans, and says when it was read', () => {
    for (const id of ['d1_storage', 'd1_database_max', 'do_storage', 'r2_storage'] as const) {
      for (const [rows, before] of [
        [night.rows, evening.rows],
        [night.paid_rows, evening.paid_rows],
      ] as const) {
        const { used, percent, breakdown } = row(before, id);
        expect(used).not.toBeNull();
        expect(row(rows, id)).toMatchObject({ used, percent, breakdown });
        expect(Date.parse(row(rows, id).measured_at ?? '')).toBe(EVENING);
      }
    }
  });

  it('leaves the lines that are counted by the day or the month to the new answer', () => {
    const fresh = read(NO_STORAGE, NIGHT);
    const counted = (rows: readonly QuotaRow[]): QuotaRow[] => rows.filter(({ period }) => period !== 'storage');
    expect(counted(night.rows)).toEqual(counted(fresh.rows));
    expect(counted(night.paid_rows)).toEqual(counted(fresh.paid_rows));
  });

  it('keeps the time of the first read through later answers without data, and drops it with a new reading', () => {
    const later = keepStorage(read(NO_STORAGE, LATER), stored(night, NIGHT));
    expect(Date.parse(row(later.rows, 'r2_storage').measured_at ?? '')).toBe(EVENING);
    const next = keepStorage(read({ ...FULL, r2Storage: [] }, LATER), stored(night, NIGHT));
    expect(row(next.rows, 'do_storage')).not.toHaveProperty('measured_at');
    expect(row(next.rows, 'r2_storage')).toHaveProperty('measured_at');
  });

  it("keeps each resource's size, and a stored resource nothing has used since", () => {
    const quiet = keepStorage(
      read({ ...NO_STORAGE, d1Databases: [], r2Ops: [] }, NIGHT),
      stored(evening, EVENING),
    ).resources;
    expect(quiet.r2).toEqual([
      { id: 'mail-hero-store', size_bytes: 781_000_000, class_a: 0, class_b: 0 },
      { id: 'backup-synthetic', size_bytes: 56_000_000, class_a: 0, class_b: 0 },
    ]);
    expect(quiet.d1.map(({ id, size_bytes, rows_read }) => [id, size_bytes, rows_read])).toEqual([
      [SYNTHETIC_D1[0], 38_900_000, 0],
      [SYNTHETIC_D1[1], 7_300_000, 0],
    ]);
    expect(night.resources.r2.map(({ id, size_bytes, class_a }) => [id, size_bytes, class_a])).toEqual([
      ['mail-hero-store', 781_000_000, 15_900],
      ['backup-synthetic', 56_000_000, 1_210],
    ]);
  });

  it('takes a new answer with readings as it is, and has nothing to keep without an earlier one', () => {
    expect(keepStorage(read(FULL, LATER), stored(night, NIGHT))).toEqual(read(FULL, LATER));
    const first = read(NO_STORAGE, NIGHT);
    expect(keepStorage(first, NO_USAGE)).toEqual(first);
    // A line that never had a reading stays without one.
    expect(row(keepStorage(first, stored(first, EVENING)).rows, 'do_storage').used).toBeNull();
  });
});
