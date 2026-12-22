/**
 * What the pages draw, worked out from one overview: the UTC days each namespace has a record of, each copy's cell in
 * the daily grid, the totals and how long the quota lasts. A day without a record is null, never 0. No DOM.
 */
import type { CellState } from '@ziyixi/ui-charts';
import {
  BackupCopy_DrillState as Drill,
  type BackupCopy,
  type NamespaceDay,
} from '@ziyixi/proto/storage/ui/v1/history_pb';
import {
  UsageCount_Operation as Operation,
  UsageCount_Outcome as Outcome,
  type Overview,
  type UsageCount,
} from '@ziyixi/proto/storage/ui/v1/overview_pb';
import { bytes, DAY, HOUR, ms, num, shortDay, utcDay, utcDays } from './format.ts';

/** Days on the wide charts, and in the grid of the second copies. */
export const CHART_DAYS = 28;
export const GRID_DAYS = 14;
/** The copies arrive once a day; past this one is late. */
const COPY_FRESH = 36 * HOUR;

export interface DayRecord {
  /** The namespace's bytes as the day began; null when they were not kept. */
  readonly start: number | null;
  /** Files written that day; null when nothing is known of it. */
  readonly files: number | null;
  readonly bytes: number;
  readonly failures: number;
  /** When the newest of them was written; 0 when it is not known. */
  readonly last: number;
}

export type History = ReadonlyMap<string, ReadonlyMap<string, DayRecord>>;

/** namespaces/{namespace}/days/{day}, taken apart. */
function dayName(name: string): readonly [namespace: string, day: string] {
  const [, namespace = '', , day = ''] = name.split('/');
  return [namespace, day];
}

export function historyOf(days: readonly NamespaceDay[]): History {
  const history = new Map<string, Map<string, DayRecord>>();
  for (const record of days) {
    const [namespace, day] = dayName(record.name);
    const own = history.get(namespace) ?? new Map<string, DayRecord>();
    history.set(namespace, own);
    own.set(day, {
      start: record.startBytes ?? null,
      files: record.objectCount ?? null,
      bytes: record.writtenBytes ?? 0,
      failures: record.failureCount,
      last: ms(record.lastWriteTime),
    });
  }
  return history;
}

export interface NamespaceTotal {
  readonly namespace: string;
  readonly bytes: number;
}

/** The namespaces that hold something, the largest first. */
export function totalsOf(overview: Overview): NamespaceTotal[] {
  return (overview.quota?.namespaces ?? [])
    .map((each) => ({ namespace: each.name.slice('namespaces/'.length), bytes: each.usedBytes }))
    .filter((each) => each.bytes > 0)
    .sort((a, b) => b.bytes - a.bytes);
}

/** Every namespace the overview names, in name order: keys, writes, the scan and the quota. */
export function namespacesOf(overview: Overview): string[] {
  const names = new Set([
    ...overview.clients.map((client) => client.namespace),
    ...overview.usage.map((count) => count.namespace),
    ...(overview.objectScan?.namespaces ?? []).map((each) => each.namespace),
    ...(overview.quota?.namespaces ?? []).map((each) => each.name.slice('namespaces/'.length)),
  ]);
  return [...names].sort();
}

/** All namespaces' bytes as each day began; null for a day without a record. */
export function openingTotals(history: History, days: readonly string[]): (number | null)[] {
  return days.map((day) => {
    const starts = [...history.values()].flatMap((own) => own.get(day)?.start ?? []);
    return starts.length === 0 ? null : starts.reduce((sum, value) => sum + value, 0);
  });
}

export interface WrittenDay {
  readonly files: number;
  readonly bytes: number;
  readonly failures: number;
  /** Each namespace that wrote, the largest first. */
  readonly parts: readonly { readonly namespace: string; readonly record: DayRecord }[];
}

/** What all namespaces wrote on a day; null when no record names it. */
export function writtenOn(history: History, day: string): WrittenDay | null {
  const parts = [...history]
    .flatMap(([namespace, own]) => {
      const record = own.get(day);
      return record === undefined || (record.files === null && record.failures === 0) ? [] : [{ namespace, record }];
    })
    .sort((a, b) => b.record.bytes - a.record.bytes);
  if (parts.length === 0) return null;
  const sum = (of: (record: DayRecord) => number) => parts.reduce((total, { record }) => total + of(record), 0);
  return {
    files: sum((record) => record.files ?? 0),
    bytes: sum((record) => record.bytes),
    failures: sum((record) => record.failures),
    parts,
  };
}

export interface Cell {
  readonly state: CellState;
  readonly text: string;
}

/** One copy on one day of the grid. `firstCounted`: from this day on, a day without a write had none. */
export function copyCell(record: DayRecord | undefined, day: string, now: number, firstCounted: string): Cell {
  const files = record?.files ?? 0;
  const failures = record?.failures ?? 0;
  if (files > 0) {
    const written = `${num(files)} 个文件，${bytes(record?.bytes ?? 0)}`;
    if (failures === 0) return { state: 'ok', text: written };
    return { state: 'warn', text: `${written}；${failures} 次没写成，重试后成功` };
  }
  const today = day === utcDay(now);
  if (failures > 0) return { state: today ? 'warn' : 'danger', text: `${failures} 次都没写成` };
  if (today) return { state: 'unknown', text: '今天还没写' };
  if (firstCounted !== '' && day >= firstCounted) return { state: 'idle', text: '当天没有写入' };
  return { state: 'unknown', text: '没有记录' };
}

/** The second copies: every copy but Storage's own backup, which stands last and has no namespace. */
export const secondCopies = (overview: Overview): BackupCopy[] =>
  overview.copies.filter((copy) => copy.namespace !== '');

/** When a namespace was last written; the end of its newest written day when only the day is known; 0 for never. */
export function lastWrite(history: History, namespace: string): number {
  const times = [...(history.get(namespace) ?? [])]
    .filter(([, record]) => (record.files ?? 0) > 0)
    .map(([day, record]) => record.last || Date.parse(`${day}T00:00:00Z`) + DAY);
  return Math.max(0, ...times);
}

export const isFresh = (time: number, now: number): boolean => now - time <= COPY_FRESH;

/** Whether a copy without a record is really missing: each has had its day to be written since the counting began. */
export const isCounted = (firstCounted: string, now: number): boolean =>
  firstCounted !== '' && !isFresh(Date.parse(`${firstCounted}T00:00:00Z`), now);

export type Drilled = 'passed' | 'failed' | 'waiting' | 'elsewhere';

const DRILLED: Readonly<Partial<Record<Drill, Drilled>>> = {
  [Drill.PASSED]: 'passed',
  [Drill.FAILED]: 'failed',
  [Drill.ELSEWHERE]: 'elsewhere',
};

/** How the newest drill ended. A new app's drill finds no backup until the first is written: it waits, nothing broke. */
export function drilled(copy: BackupCopy): Drilled {
  const first = copy.failureReason === 'no_backup' && copy.lastPassTime === undefined;
  return first ? 'waiting' : (DRILLED[copy.drillState] ?? 'waiting');
}

/** The UTC day of a `backups/<job start>/` prefix; empty for another name. */
export const backupDay = (prefix: string): string => /^backups\/(\d{4}-\d{2}-\d{2})T/.exec(prefix)?.[1] ?? '';

export interface Runway {
  /** How long until the quota is full, as the page prints it. */
  readonly number: string;
  readonly unit: string;
  readonly sub: string;
}

const RUNWAY_DAYS = 3;

/** How long the quota lasts at the speed of the kept days. */
export function runway(totals: readonly (number | null)[], used: number, limit: number): Runway {
  const kept = totals.flatMap((total, index) => (total === null ? [] : [{ total, days: totals.length - 1 - index }]));
  const [first] = kept;
  if (first === undefined || first.days < RUNWAY_DAYS)
    return { number: '还算不出', unit: '', sub: `每天的大小刚开始记，满 ${RUNWAY_DAYS} 天后才有速度` };
  const speed = (used - first.total) / first.days;
  const measured = `按最近 ${first.days} 天的速度`;
  if (used >= limit) return { number: '已经满了', unit: '', sub: `额度 ${bytes(limit)}` };
  if (speed <= 0) return { number: '不会满', unit: '', sub: `${measured}，没有变大` };
  const days = (limit - used) / speed;
  const sub = `${measured}（每天 +${bytes(speed)}），到 ${bytes(limit)}`;
  if (days >= 730) return { number: '2 年以上', unit: '', sub };
  return days >= 60
    ? { number: String(Math.floor(days / 30)), unit: '个月', sub }
    : { number: String(Math.floor(days)), unit: '天', sub };
}

/** The share of a namespace's bytes added in the last week; null when that day's total was not kept. */
export function weekGrowth(totals: readonly (number | null)[], used: number): number | null {
  const before = totals.at(-8);
  return before === null || before === undefined ? null : used - before;
}

// ---- The requests of the last 14 days ---------------------------------------------------------------------------------

const ORDINARY: ReadonlySet<Outcome> = new Set([Outcome.OK, Outcome.NOT_FOUND, Outcome.CONFLICT]);
const WRITES: ReadonlySet<Operation> = new Set([Operation.PUT, Operation.BATCH_CREATE]);

export interface Requests {
  readonly ok: number;
  readonly limited: number;
  readonly failed: number;
  readonly written: number;
  readonly uploaded: number;
  readonly downloaded: number;
}

export function requestsOf(counts: readonly UsageCount[]): Requests {
  const sum = (of: (count: UsageCount) => number, when: (count: UsageCount) => boolean = () => true) =>
    counts.reduce((total, count) => total + (when(count) ? of(count) : 0), 0);
  const requests = (count: UsageCount) => count.requestCount;
  return {
    ok: sum(requests, (count) => ORDINARY.has(count.outcome)),
    limited: sum(requests, (count) => count.outcome === Outcome.RATE_LIMITED),
    failed: sum(requests, (count) => count.outcome === Outcome.FAILED),
    written: sum(
      (count) => count.objectCount,
      (count) => WRITES.has(count.operation),
    ),
    uploaded: sum((count) => count.uploadBytes),
    downloaded: sum((count) => count.downloadBytes),
  };
}

export const allRequests = (requests: Requests): number => requests.ok + requests.limited + requests.failed;

/** The largest group the callers' batches reached, and their average. */
export function batchesOf(counts: readonly UsageCount[]): { batches: number; average: number; largest: number } {
  const done = counts.filter((count) => count.operation === Operation.BATCH_CREATE && count.outcome === Outcome.OK);
  const batches = done.reduce((total, count) => total + count.requestCount, 0);
  const files = done.reduce((total, count) => total + count.objectCount, 0);
  return {
    batches,
    average: batches === 0 ? 0 : files / batches,
    largest: Math.max(0, ...done.map((count) => count.maxBatchObjectCount)),
  };
}

// ---- One overview, ready to draw --------------------------------------------------------------------------------------

export interface Model {
  readonly overview: Overview;
  readonly now: number;
  readonly history: History;
  /** The UTC days of the wide charts, the oldest first. */
  readonly days: readonly string[];
  readonly labels: readonly string[];
  readonly today: string;
  /** The first day whose writes were counted as they came; empty before it. */
  readonly firstCounted: string;
  readonly used: number;
  readonly limit: number;
  /** Every namespace's bytes as each of `days` began. */
  readonly opening: readonly (number | null)[];
  readonly totals: readonly NamespaceTotal[];
}

export function modelOf(overview: Overview, now: number): Model {
  const history = historyOf(overview.days);
  const days = utcDays(now, CHART_DAYS);
  return {
    overview,
    now,
    history,
    days,
    labels: days.map(shortDay),
    today: utcDay(now),
    firstCounted: overview.firstCountedDay ?? '',
    used: overview.quota?.usedBytes ?? 0,
    limit: overview.quota?.limitBytes ?? 0,
    opening: openingTotals(history, days),
    totals: totalsOf(overview),
  };
}
