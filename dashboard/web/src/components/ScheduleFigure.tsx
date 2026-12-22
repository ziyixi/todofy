import { columns, monthDay, type ColumnsOptions } from '@ziyixi/ui-charts';
import { Chart, Figure } from '@ziyixi/ui-charts/react';
import { useMemo } from 'react';
import type { ReadSchedulesResponse } from '@ziyixi/proto/assistant/records/v1/records_service_wire';
import { useSchedules } from '../api/queries';
import {
  countKind,
  dayStart,
  firstWatched,
  KIND_WORDS,
  lastDays,
  nextDay,
  slotsBetween,
  type Slot,
} from '../lib/schedules';
import { routeHash } from '../router';
import { KIND_COLOURS } from './ScheduleDetails';

const COUNTED = ['ok', 'back', 'missed', 'later'] as const;

/** How often the tasks were due on each of the last fourteen days, by how it went; a day before the first report is a gap. */
export function runColumns(
  registry: ReadSchedulesResponse,
  now: number,
  options: Pick<ColumnsOptions, 'height' | 'pick'>,
) {
  const first = firstWatched(registry);
  const days = lastDays(now).map((day) => ({ day, slots: slotsBetween(registry.tasks, day, nextDay(day)) }));
  const count = (slots: readonly Slot[], kind: (typeof COUNTED)[number]) =>
    // What still runs or waits to be made up is not over: it counts with what is still to come.
    countKind(slots, kind) + (kind === 'later' ? countKind(slots, 'running') + countKind(slots, 'owed') : 0);
  return columns({
    label: '每天跑几次',
    at: days.map(({ day }) => monthDay(day)),
    axis: false,
    series: COUNTED.map((kind) => ({
      name: kind === 'later' ? '还没完' : KIND_WORDS[kind],
      values: days.map(({ day, slots }) => (first === null || nextDay(day) <= first ? null : count(slots, kind))),
      colour: kind === 'ok' ? 'ok-soft' : KIND_COLOURS[kind],
    })),
    ...options,
  });
}

/** What today's runs come to, in a few words. */
function standing(today: readonly Slot[], silent: boolean): string {
  if (silent) return '还没有任务报到过';
  const missed = countKind(today, 'missed');
  const owed = countKind(today, 'owed');
  if (missed > 0) return `漏了 ${missed} 次`;
  if (owed > 0) return `${owed} 次等着补`;
  const back = countKind(today, 'back');
  return back > 0 ? `补回来 ${back} 次，没有漏` : '没有漏';
}

/** 定时任务 on 总览: how many of today's runs are done, and the last fourteen days; its page has the rest. */
export function ScheduleFigure({ span }: { span: number }) {
  const query = useSchedules();
  const registry = query.data?.registry;
  const now = registry === undefined ? 0 : Date.parse(registry.generated_at);
  const drawing = useMemo(
    () => (registry === undefined ? null : runColumns(registry, now, { height: 52 })),
    [registry, now],
  );
  const today = registry === undefined ? [] : slotsBetween(registry.tasks, dayStart(now), nextDay(dayStart(now)));
  const known = registry !== undefined && registry.tasks.length > 0;
  return (
    <Figure
      title="定时任务"
      span={span}
      number={known ? String(countKind(today, 'ok') + countKind(today, 'back')) : '—'}
      unit={known ? `/ ${today.length} 次，今天` : ''}
      sub={
        known
          ? standing(today, firstWatched(registry) === null)
          : query.isError
            ? '读不到登记'
            : registry === undefined
              ? ''
              : '还没有登记任务'
      }
      aside={<a href={routeHash({ view: 'schedules' })}>定时任务</a>}
    >
      {known && drawing !== null ? <Chart drawing={drawing} /> : null}
    </Figure>
  );
}
