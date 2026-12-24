/**
 * An app's two weeks on one time axis (docs/design.md "Home's pages"): how much it handled, how it stood, its releases,
 * its items, the operations run on it and its backups, so what happened together stands together.
 */
import { count, timeline, type TimelineLane } from '@ziyixi/ui-charts';
import { Chart, Legend, Panel } from '@ziyixi/ui-charts/react';
import { useMemo } from 'react';
import type { AppBackup, AppRecord } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import type { SystemOverview } from '@ziyixi/proto/dashboard/ui/v1/system_overview_wire';
import type { RegistryEntry } from '../../../worker/src/api-types.ts';
import { formatBytesDecimal, formatRelative } from '../lib/format';
import { itemIdOf } from '../lib/ops-labels';
import { lastDays, stateRuns, stretches } from '../lib/overview';
import { backupRuns, countedStop, handled, itemRun, operationRuns, releaseRun } from '../lib/past';
import type { Reg } from '../lib/registry';
import type { Release } from '../lib/release-history';
import { routeHash } from '../router';

export interface AppPastProps {
  readonly reg: Reg;
  readonly entry: RegistryEntry;
  readonly overview: SystemOverview | undefined;
  readonly releases: readonly Release[];
  readonly record: AppRecord | undefined;
  /** In place of how many releases and items there were while those answers are not read (unreadWord). */
  readonly releasesUnread: string | null;
  readonly recordUnread: string | null;
  /** Its last complete backup, and what is known of its second copy and its verification. */
  readonly backupAt: string | null;
  readonly extra: AppBackup | undefined;
  readonly now: Date;
  /** Opens the day a mark is on. */
  readonly onDay: (at: number) => void;
}

const times = (many: number, unit: string): string => (many === 0 ? '没有' : `${String(many)} ${unit}`);

function lanesOf(props: AppPastProps): TimelineLane[] {
  const { reg, entry, overview, releases, record, backupAt, extra, now, onDay } = props;
  const history = overview?.entries.find(({ id }) => id === entry.id);
  const from = lastDays(now)[0]?.from ?? 0;
  const items = (record?.items ?? []).filter((item) => itemRun(reg, item, now, () => undefined).to >= from);
  const operations = operationRuns(record?.operations ?? [], now).filter((run) => run.from >= from);
  const backups = backupRuns(backupAt, extra, now).filter((run) => run.from >= from);
  return [
    ...(overview === undefined || history === undefined
      ? []
      : [
          {
            name: '状态',
            runs: stateRuns(stretches(history, overview.starts_at), (stretch) => onDay(stretch.from)),
          },
        ]),
    {
      name: '上线',
      note: props.releasesUnread ?? times(releases.length, '次'),
      runs: releases.map((release) => releaseRun(entry.name, release, now, () => onDay(release.at))),
    },
    {
      name: '事项',
      note: props.recordUnread ?? times(items.length, '件'),
      runs: items.map((item) =>
        itemRun(reg, item, now, () => window.location.assign(routeHash({ view: 'items', item: itemIdOf(item.name) }))),
      ),
    },
    ...(operations.length === 0 ? [] : [{ name: '操作', note: times(operations.length, '次'), runs: operations }]),
    ...(backups.length === 0
      ? []
      : [{ name: '备份', note: backupAt === null ? '' : formatRelative(backupAt, now), runs: backups }]),
  ];
}

export function AppPast(props: AppPastProps) {
  const { reg, entry, overview, releases, record, releasesUnread, recordUnread, backupAt, extra, now, onDay } = props;
  const amounts = useMemo(
    () => handled(countedStop(overview, entry.id)?.throughput ?? null, lastDays(now)[0]?.from ?? 0, now),
    [overview, entry, now],
  );
  const drawing = useMemo(() => {
    const lanes = lanesOf({
      reg,
      entry,
      overview,
      releases,
      record,
      releasesUnread,
      recordUnread,
      backupAt,
      extra,
      now,
      onDay,
    });
    return timeline({
      label: `${entry.name}最近 14 天`,
      from: lastDays(now)[0]?.from ?? 0,
      to: now.getTime(),
      zoom: true,
      laneHeight: 28,
      lanes,
      ...(amounts === null
        ? {}
        : {
            lines: {
              at: amounts.at,
              height: 130,
              series: [{ name: amounts.unit === '字节' ? '大小' : amounts.unit, values: amounts.values, area: true }],
              format: (value: number) => (amounts.unit === '字节' ? formatBytesDecimal(value) : count(value)),
              pick: (index: number) => onDay(amounts.at[index] ?? 0),
            },
          }),
    });
  }, [reg, entry, overview, releases, record, releasesUnread, recordUnread, backupAt, extra, now, onDay, amounts]);
  return (
    <Panel
      title="这两周"
      note={`${amounts === null ? '' : amounts.unit === '字节' ? '上面是每天的大小，' : `上面是每天多少${amounts.unit}，`}点一处看那一天，点事项进它的页面`}
      aside={
        <Legend
          items={[
            { name: '正常', colour: 'ok-soft' },
            { name: '小问题', colour: 'warn' },
            { name: '中断', colour: 'danger' },
            { name: '读不到', colour: 'neutral' },
          ]}
        />
      }
    >
      <Chart drawing={drawing} />
    </Panel>
  );
}
