/**
 * GetActivity (../../docs/design.md §8.4): the focus of the last two weeks by the hour, for the charts of 时间线: every
 * device together, each device, and the sites read most. Computed from the visits when asked: one scan of
 * visits(start_ms, id) as the timeline's (timeline.ts), at most ACTIVITY_MAX_VISITS rows, newest first, so an answer
 * over more says from when it counts. Hours are counted from the start the UI asked for, its own midnight.
 */
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { ActivitySchema, type Activity } from '@ziyixi/proto/recall/ui/v1/activity_pb';
import { spansOf } from './feed.ts';
import { ACTIVITY_MAX_VISITS, ACTIVITY_RECENT, ACTIVITY_SITES, HOUR, VISIT_MAX_MS } from './limits.ts';
import { time, visitMessage } from './model.ts';
import { firstVisitMs } from './status.ts';
import { hostOfKey, type Store, type VisitRow } from './store.ts';
import { listVisits } from './timeline.ts';

type Span = readonly [start: number, end: number];

interface Read extends Pick<VisitRow, 'device_id' | 'device_label' | 'start_ms' | 'spans'> {
  [column: string]: SqlStorageValue;
  host_key: string;
}

/** The hours the focus of one thing falls in, in milliseconds; overlapping spans count once. */
function hourly(spans: readonly Span[], start: number, hours: number): number[] {
  const out = Array.from({ length: hours }, () => 0);
  const end = start + hours * HOUR;
  let covered = start;
  for (const [from, to] of spans.toSorted((a, b) => a[0] - b[0])) {
    const last = Math.min(to, end);
    for (let at = Math.max(from, covered); at < last;) {
      const hour = Math.floor((at - start) / HOUR);
      const next = Math.min(last, start + (hour + 1) * HOUR);
      out[hour] = (out[hour] ?? 0) + next - at;
      at = next;
    }
    covered = Math.max(covered, last);
  }
  return out;
}

const seconds = (lengths: readonly number[]) => lengths.map((length) => Math.round(length / 1000));
const sum = (values: readonly number[]) => values.reduce((all, value) => all + value, 0);

/** What `keyOf` names, each with its hours, the most focused first. */
function ranked(
  visits: readonly (readonly [Read, readonly Span[]])[],
  keyOf: (visit: Read) => string,
  start: number,
  hours: number,
): { readonly key: string; readonly focus: number[] }[] {
  const spans = new Map<string, Span[]>();
  for (const [visit, own] of visits) {
    const key = keyOf(visit);
    const held = spans.get(key);
    if (held === undefined) spans.set(key, [...own]);
    else held.push(...own);
  }
  return [...spans]
    .map(([key, own]) => ({ key, focus: seconds(hourly(own, start, hours)) }))
    .map((each) => ({ ...each, total: sum(each.focus) }))
    .filter(({ total }) => total > 0)
    .sort((a, b) => b.total - a.total || a.key.localeCompare(b.key));
}

/** The first instant the counts cover: the asked start, the first visit after it, or the oldest visit read. */
function recordStart(store: Store, start: number, visits: readonly Read[]): number | null {
  if (visits.length >= ACTIVITY_MAX_VISITS) return visits.at(-1)?.start_ms ?? start;
  const first = firstVisitMs(store);
  return first === null ? null : Math.max(start, first);
}

/** The focus since `start`, a time at most ACTIVITY_MAX_MS before `now`. */
export function activityMessage(store: Store, start: number, now: number): Activity {
  const hours = Math.max(1, Math.ceil((now - start) / HOUR));
  const rows = store.all<Read>(
    `SELECT v.device_id, v.device_label, v.start_ms, v.spans, p.host_key
     FROM visits v JOIN pages p ON p.rowid = v.page_rowid
     WHERE v.start_ms >= ? AND v.start_ms < ? AND v.end_ms > ?
     ORDER BY v.start_ms DESC LIMIT ?`,
    start - VISIT_MAX_MS,
    now,
    start,
    ACTIVITY_MAX_VISITS,
  );
  const visits = rows.map((row) => [row, spansOf(row)] as const);
  const labels = new Map(rows.toReversed().map((row) => [row.device_id, row.device_label]));
  const sites = ranked(visits, (visit) => visit.host_key, start, hours).slice(0, ACTIVITY_SITES);
  const recent = listVisits(store, {
    pageRowid: null,
    deviceId: null,
    start,
    end: null,
    descending: true,
    after: null,
    size: ACTIVITY_RECENT,
  }).slice(0, ACTIVITY_RECENT);
  return create(ActivitySchema, {
    name: 'activity',
    startTime: timestampFromMs(start),
    recordStartTime: time(recordStart(store, start, rows)),
    focusSeconds: seconds(
      hourly(
        visits.flatMap(([, spans]) => spans),
        start,
        hours,
      ),
    ),
    devices: ranked(visits, (visit) => visit.device_id, start, hours).map(({ key, focus }) => ({
      deviceId: key,
      deviceLabel: labels.get(key) ?? '',
      focusSeconds: focus,
    })),
    sites: sites.map(({ key, focus }) => ({
      site: hostOfKey(key),
      hours: focus.flatMap((value, hourOffset) => (value > 0 ? [{ hourOffset, focusSeconds: value }] : [])),
    })),
    recentVisits: recent.map(visitMessage),
  });
}
