/**
 * What happened to the apps over two weeks, as 应用, 事项 and 备份 draw it on one time axis: how each stood, its releases,
 * its items, the operations run on it and its backups. Pure functions.
 */
import { dayWords, type TimelineRun } from '@ziyixi/ui-charts';
import type { AppBackup, AppOperation, OpsItemSummary } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import type { ReleaseHistory } from '@ziyixi/proto/dashboard/ui/v1/release_history_wire';
import type { MapStop, SystemOverview, Throughput } from '@ziyixi/proto/dashboard/ui/v1/system_overview_wire';
import { formatDayTime } from './format';
import { reasonLabel, SEVERITY } from './labels';
import { itemIdOf, ITEM_STATE, RUN_STATE, VIA } from './ops-labels';
import type { Day, Stretch } from './overview';
import type { Reg } from './registry';
import { releases, type Release } from './release-history';
import { shortSha, unitEntry } from './releases';

const HOUR_MS = 3_600_000;

/** Every app's releases of the last two weeks, by its entry. */
export function releasesByEntry(reg: Reg, history: ReleaseHistory | undefined): ReadonlyMap<string, Release[]> {
  const found = new Map<string, Release[]>();
  for (const release of history === undefined ? [] : releases(history)) {
    const entry = unitEntry(reg, release.unit);
    if (entry !== null) found.set(entry, [...(found.get(entry) ?? []), release]);
  }
  return found;
}

/** A release as a dot; one that took more than one try stands out by shape and colour. */
export function releaseRun(name: string, release: Release, now: Date, pick?: () => void): TimelineRun {
  const again = release.attempt > 1;
  return {
    from: release.at,
    to: release.at,
    colour: again ? 'warn' : 1,
    shape: again ? 'diamond' : 'dot',
    tip: {
      title: name,
      rows: [{ name: formatDayTime(new Date(release.at).toISOString(), now), value: shortSha(release.commit.source) }],
      note: again ? `上线，第 ${String(release.attempt)} 次才成功` : '上线',
    },
    ...(pick === undefined ? {} : { pick }),
  };
}

/** How long, in hours, an app was not well in the stretches. */
export const troubledHours = (all: readonly Stretch[]): number =>
  all
    .filter(({ state }) => state === 'warn' || state === 'danger')
    .reduce((sum, { from, to }) => sum + (to - from) / HOUR_MS, 0);

/** Which of the days a moment falls on; null outside them. */
export function dayIndex(days: readonly Day[], at: number): number | null {
  const index = days.findIndex((day) => at >= day.from && at < day.to);
  return index < 0 ? null : index;
}

/** The stop of the system map that counts what goes through an app. */
export const countedStop = (overview: SystemOverview | undefined, entry: string): MapStop | null =>
  [...(overview?.stops ?? []), ...(overview?.base ?? [])].find(
    (stop) => stop.entry === entry && stop.throughput !== null,
  ) ?? null;

/** An app's amount on each whole day since `from`, at the day's middle; today is not over and is left out. */
export interface Amounts {
  readonly unit: string;
  readonly at: readonly number[];
  readonly values: readonly (number | null)[];
}

const noon = (day: string): number => Date.parse(`${day}T12:00:00Z`);

/** What an app handled each day, or null when nothing counts it by day. */
export function handled(throughput: Throughput | null, from: number): Amounts | null {
  const days = (throughput?.days ?? []).slice(0, -1).filter(({ day }) => noon(day) >= from);
  return throughput === null || days.length < 2
    ? null
    : { unit: throughput.unit, at: days.map(({ day }) => noon(day)), values: days.map(({ value }) => value) };
}

const ENDED: ReadonlySet<string> = new Set(['closed', 'harmless']);

/** An item is over when it was closed or found harmless. */
export const itemOver = (item: Pick<OpsItemSummary, 'state'>): boolean => ENDED.has(item.state);

/** An item from when it opened to when it was closed, or to now. */
export function itemRun(item: OpsItemSummary, now: Date, pick: () => void): TimelineRun {
  const over = itemOver(item);
  return {
    from: Date.parse(item.opened_at),
    to: over ? Date.parse(item.state_at) : now.getTime(),
    colour: over ? 'quiet' : item.severity === 'critical' ? 'danger' : item.severity === 'warning' ? 'warn' : 1,
    tip: {
      title: `${itemIdOf(item.name)} ${reasonLabel(item.code)}`,
      rows: [
        { name: '现在', value: ITEM_STATE[item.state].label },
        { name: '轻重', value: SEVERITY[item.severity].label },
        { name: '开始', value: formatDayTime(item.opened_at, now) },
        ...(over ? [{ name: '结束', value: formatDayTime(item.state_at, now) }] : []),
      ],
    },
    pick,
  };
}

const LOST: ReadonlySet<string> = new Set(['failed', 'refused', 'lost']);

/** The latest runs of an app's operations, each a dot. */
export function operationRuns(operations: readonly AppOperation[], now: Date): TimelineRun[] {
  return operations.flatMap((operation) =>
    operation.runs.map((run): TimelineRun => {
      const at = Date.parse(run.at);
      const lost = LOST.has(run.state);
      return {
        from: at,
        to: at,
        colour: lost ? 'danger' : 5,
        shape: lost ? 'diamond' : 'dot',
        tip: {
          title: operation.title,
          rows: [
            { name: formatDayTime(run.at, now), value: RUN_STATE[run.state] ?? run.state },
            { name: '谁', value: VIA[run.via] },
          ],
        },
      };
    }),
  );
}

/** What a backup is known by: its newest complete one, its second copy, and the newest that was read back. */
export function backupRuns(at: string | null, extra: AppBackup | undefined, now: Date): TimelineRun[] {
  const copy = extra?.backup?.second_copy?.copy_time;
  const checked = extra?.backup?.verification;
  const dot = (time: string | null | undefined, title: string, colour: TimelineRun['colour'], bad = false) =>
    time == null
      ? []
      : [
          {
            from: Date.parse(time),
            to: Date.parse(time),
            colour: bad ? ('danger' as const) : colour,
            ...(bad ? { shape: 'diamond' as const } : {}),
            tip: { title, rows: [{ name: '时间', value: formatDayTime(time, now) }] },
          },
        ];
  const failed = checked?.result !== undefined && checked.result !== 'passed';
  return [
    ...dot(checked?.end_time, failed ? '读回校验没有通过' : '读回校验通过', 'ok', failed),
    ...dot(copy, '第二副本', 4),
    ...dot(at, '完整备份', 1),
  ];
}

/** `rows`, in the order given, under the local day each is of. */
export function byDay<T>(rows: readonly T[], time: (row: T) => string): [day: string, rows: T[]][] {
  const days = new Map<string, T[]>();
  for (const row of rows) {
    const day = dayWords(Date.parse(time(row)));
    days.set(day, [...(days.get(day) ?? []), row]);
  }
  return [...days];
}
