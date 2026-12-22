/**
 * What the watches did, counted by the hour for the charts of the UI's first page (GetActivity; ../../docs/design.md
 * §6): changes decided, failed checks, and how long each way of reading takes. Counts, times and IDs only. The rows of
 * `watch_hours` exist only for the hours in which something happened to a watch; `check_hours` has at most one row per
 * way of reading and hour. Both are written by the check they count and kept ACTIVITY_KEPT_MS (store.ts).
 *
 * The changes themselves cannot tell the history: a busy watch keeps only its newest ones (store.ts pruneWatch), so a
 * change is counted when it is decided, under the hour it was found in.
 */
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import {
  ActivitySchema,
  ReadActivity_Method,
  type Activity,
  type ActiveHour,
} from '@ziyixi/proto/watch/ui/v1/activity_pb';
import type { WatchConfig } from './config.ts';
import { ACTIVITY_SHOWN_MS, BROKEN_AFTER_FAILURES, HOUR } from './limits.ts';
import type { ChangeStateName, Store } from './store.ts';

export type ReadMethod = 'http' | 'browser' | 'api';

const METHODS: readonly (readonly [ReadMethod, ReadActivity_Method])[] = [
  ['http', ReadActivity_Method.DIRECT],
  ['browser', ReadActivity_Method.BROWSER],
  ['api', ReadActivity_Method.API],
];

const hourOf = (at: number): number => Math.floor(at / HOUR);

/** How a watch's page is read: in a browser, or by a request for JSON or for anything else. */
export function readMethod(config: Pick<WatchConfig, 'fetcher' | 'source'>): ReadMethod {
  if (config.fetcher === 'browser') return 'browser';
  return config.source.kind === 'json' ? 'api' : 'http';
}

/** Counts a change once it is decided, under the hour it was found in. */
export function countDecision(
  store: Store,
  watchId: string,
  detectTime: number,
  state: Extract<ChangeStateName, 'confirmed' | 'suppressed'>,
): void {
  store.run(
    `INSERT INTO watch_hours (hour, watch_id, ${state}) VALUES (?, ?, 1)
     ON CONFLICT (hour, watch_id) DO UPDATE SET ${state} = ${state} + 1`,
    hourOf(detectTime),
    watchId,
  );
}

/** Counts a watch's failed check; `failures`: how many failed in a row, this one included. */
export function countFailure(store: Store, watchId: string, now: number, failures: number): void {
  const broken = failures >= BROKEN_AFTER_FAILURES ? 1 : 0;
  store.run(
    `INSERT INTO watch_hours (hour, watch_id, failures, broken) VALUES (?, ?, 1, ?)
     ON CONFLICT (hour, watch_id) DO UPDATE SET failures = failures + 1, broken = broken + excluded.broken`,
    hourOf(now),
    watchId,
    broken,
  );
}

/** Counts a check that ended; `answerMs`: how long its page took, null when none answered. */
export function countCheck(
  store: Store,
  check: { method: ReadMethod; now: number; failed: boolean; answerMs: number | null },
): void {
  store.run(
    `INSERT INTO check_hours (hour, method, checks, failures, answers, answer_ms) VALUES (?, ?, 1, ?, ?, ?)
     ON CONFLICT (hour, method) DO UPDATE SET checks = checks + 1, failures = failures + excluded.failures,
       answers = answers + excluded.answers, answer_ms = answer_ms + excluded.answer_ms`,
    hourOf(check.now),
    check.method,
    check.failed ? 1 : 0,
    check.answerMs === null ? 0 : 1,
    Math.max(0, Math.round(check.answerMs ?? 0)),
  );
}

interface CheckHour extends Record<string, SqlStorageValue> {
  hour: number;
  method: ReadMethod;
  checks: number;
  failures: number;
  answers: number;
  answer_ms: number;
}

interface WatchHour extends Record<string, SqlStorageValue> {
  hour: number;
  watch_id: string;
  confirmed: number;
  suppressed: number;
  failures: number;
  broken: number;
}

type HourFields = Pick<
  ActiveHour,
  'hourOffset' | 'confirmedChangeCount' | 'suppressedChangeCount' | 'failedCheckCount' | 'brokenCheckCount'
>;

/** When the checks began to be counted: the first hour kept, or now while there is none. */
function recordStart(store: Store, now: number): number {
  const hour = store.one<{ hour: number | null }>(`SELECT min(hour) AS hour FROM check_hours`)?.hour ?? null;
  return hour === null ? now : hour * HOUR;
}

/** GetActivity: two range reads on the tables' keys. */
export function activityMessage(store: Store, now: number): Activity {
  const first = hourOf(now - ACTIVITY_SHOWN_MS);
  const length = hourOf(now) - first + 1;
  const watches = new Map<string, HourFields[]>();
  for (const row of store.all<WatchHour>(`SELECT * FROM watch_hours WHERE hour BETWEEN ? AND ?`, first, hourOf(now))) {
    const hours = watches.get(row.watch_id) ?? [];
    hours.push({
      hourOffset: row.hour - first,
      confirmedChangeCount: row.confirmed,
      suppressedChangeCount: row.suppressed,
      failedCheckCount: row.failures,
      brokenCheckCount: row.broken,
    });
    watches.set(row.watch_id, hours);
  }
  const zeros = () => Array.from({ length }, () => 0);
  const reads = new Map(
    METHODS.map(([name, method]) => [
      name,
      {
        method,
        checkCounts: zeros(),
        failedCheckCounts: zeros(),
        answerCounts: zeros(),
        answerDurationMs: zeros(),
      },
    ]),
  );
  for (const row of store.all<CheckHour>(`SELECT * FROM check_hours WHERE hour BETWEEN ? AND ?`, first, hourOf(now))) {
    const entry = reads.get(row.method);
    if (entry === undefined) continue;
    const at = row.hour - first;
    entry.checkCounts[at] = row.checks;
    entry.failedCheckCounts[at] = row.failures;
    entry.answerCounts[at] = row.answers;
    entry.answerDurationMs[at] = row.answer_ms;
  }
  return create(ActivitySchema, {
    name: 'activity',
    startTime: timestampFromMs(first * HOUR),
    recordStartTime: timestampFromMs(recordStart(store, now)),
    watches: [...watches].map(([id, hours]) => ({ watch: `watches/${id}`, hours })),
    reads: [...reads.values()],
  });
}
