/**
 * The reads of a judged page since its last report (evaluate-reads.ts): snapshot IDs in `watches.reads`, a JSON list
 * that starts with the notified state and keeps the READS_KEPT - 1 newest reads after it. A read is remembered when its
 * difference was small, so the page's own movement is known; a real difference below the trigger's floor is not, so such
 * differences add up. A list that does not start with the notified state (an older row, another trigger's report) is
 * read as the notified state alone.
 */
import { READS_KEPT } from './limits.ts';
import type { WatchRow } from './store.ts';

/** The snapshot IDs of a watch's reads, the notified state first (empty: it has none yet). */
export function readsOf(row: Pick<WatchRow, 'reads' | 'baseline_id'>): readonly number[] {
  if (row.baseline_id === null) return [];
  const ids = row.reads === null ? [] : (JSON.parse(row.reads) as number[]);
  return ids[0] === row.baseline_id ? ids : [row.baseline_id];
}

/** The stored list with `more` reads after `ids`. */
export function withReads(ids: readonly number[], ...more: readonly number[]): string {
  const [told, ...rest] = [...ids, ...more];
  return JSON.stringify(told === undefined ? [] : [told, ...rest.slice(1 - READS_KEPT)]);
}

/**
 * Whether the text last seen, whose difference was small, has not yet filled the memory: then the same text again is
 * still judged, because what stays is real in the end (real-change.ts).
 */
export function isSettling(row: Pick<WatchRow, 'reads' | 'baseline_id' | 'seen_snapshot_id'>): boolean {
  const [told, ...rest] = readsOf(row);
  const seen = row.seen_snapshot_id;
  if (seen === null || seen === told || rest[rest.length - 1] !== seen) return false;
  return rest.length < READS_KEPT - 1 || rest.some((id) => id !== seen);
}
