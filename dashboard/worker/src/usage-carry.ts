/**
 * The storage readings a new usage answer lacks (docs/design.md §4). Cloudflare's storage datasets hold no row for a
 * UTC day until its first sample, hours into it, so the first answers of a day say nothing about D1, Durable Object or
 * R2 sizes. The last reading stays, with the time it was read, until a newer one arrives.
 */
import type { QuotaResource, QuotaRow } from './api-types.ts';
import type { UsageDoc } from './docs.ts';
import { isoOrNull } from './time.ts';
import type { UsageData } from './usage.ts';

type Sized = { readonly id: string; readonly size_bytes: number | null };

/** `rows` with each storage row that has no reading taken from the stored answer's, marked with when it was read. */
function keepRows(rows: readonly QuotaRow[], before: readonly QuotaRow[], fetchedAt: string | null): QuotaRow[] {
  return rows.map((row) => {
    if (row.period !== 'storage' || row.used !== null) return row;
    const last = before.find(({ id }) => id === row.id);
    const measured_at = last?.measured_at ?? fetchedAt;
    if (last === undefined || last.used === null || measured_at === null) return row;
    const { used, percent, truncated, breakdown } = last;
    return { ...row, used, percent, truncated, breakdown, measured_at };
  });
}

/** `items` with the stored sizes; `idle` makes the row of a stored resource that has not been used since. */
function keepSizes<T extends Sized>(items: readonly T[], before: readonly T[], idle: (last: T) => T): T[] {
  const kept = new Map(before.filter((item) => item.size_bytes !== null).map((item) => [item.id, item]));
  const listed = items.map((item) => ({ ...item, size_bytes: kept.get(item.id)?.size_bytes ?? null }));
  const ids = new Set(items.map(({ id }) => id));
  const unlisted = [...kept.values()].filter(({ id }) => !ids.has(id)).map(idle);
  return [...listed, ...unlisted].sort(
    (a, b) => (b.size_bytes ?? -1) - (a.size_bytes ?? -1) || a.id.localeCompare(b.id),
  );
}

/** The answer `data`, with the storage readings it lacks kept from `previous`, the stored answer. */
export function keepStorage(data: UsageData, previous: UsageDoc): UsageData {
  const fetchedAt = isoOrNull(previous.fetched_at);
  const rows = keepRows(data.rows, previous.rows, fetchedAt);
  const kept = (id: QuotaResource): boolean => rows.some((row) => row.id === id && row.measured_at !== undefined);
  const { d1, r2 } = data.resources;
  return {
    ...data,
    rows,
    paid_rows: keepRows(data.paid_rows, previous.paid_rows ?? [], fetchedAt),
    resources: {
      ...data.resources,
      d1: kept('d1_storage')
        ? keepSizes(d1, previous.resources?.d1 ?? [], (last) => ({ ...last, rows_read: 0, rows_written: 0 }))
        : d1,
      r2: kept('r2_storage')
        ? keepSizes(r2, previous.resources?.r2 ?? [], (last) => ({ ...last, class_a: 0, class_b: 0 }))
        : r2,
    },
  };
}
