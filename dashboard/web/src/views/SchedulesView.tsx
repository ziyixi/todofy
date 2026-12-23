/**
 * 定时任务 (docs/design.md §6.1): the assistant's own scheduled tasks as Personal MCP's registry has them: what ran today,
 * what was missed and made up, and how long each has gone without being done. Everything is judged when the registry is
 * read (`generated_at`), so the charts have no clock of their own; only its age in words has one.
 */
import { bars, matrix, monthDay, timeline, type Share, type Step } from '@ziyixi/ui-charts';
import { Board, Chart, Facts, Figure, Legend, Panel, Steps } from '@ziyixi/ui-charts/react';
import { Segmented, Select } from '@ziyixi/ui-kit';
import { useMemo, useState } from 'react';
import type { ReadSchedulesResponse, ScheduledTask } from '@ziyixi/proto/assistant/records/v1/records_service_wire';
import { useSchedules } from '../api/queries';
import { PageUnread, ReadAgain, usePageAge } from '../components/PageRead';
import { KIND_COLOURS, lanesOf, ScheduleDetail, type Open, type Opened } from '../components/ScheduleDetails';
import { runColumns } from '../components/ScheduleFigure';
import { Empty } from '../components/ui';
import {
  countKind,
  dayCell,
  dayStart,
  DAYS_SHOWN,
  KIND_WORDS,
  lastDays,
  nextDay,
  REASON_WORDS,
  reasonOf,
  sinceDone,
  slotsBetween,
  taskLabel,
  span,
  whenNext,
  type Kind,
  type Reason,
  type Slot,
} from '../lib/schedules';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** The list is compared with the assistant's own once a week; later than this it did not happen. */
const SYNC_LATE_MS = 9 * DAY_MS;
const LEGEND: readonly Kind[] = ['ok', 'back', 'missed', 'later'];
const REASONS: readonly Reason[] = ['not_started', 'not_finished', 'said_failed'];

type RangeChoice = 'day' | 'week';
const RANGES = [
  { value: 'day', label: '今天' },
  { value: 'week', label: '7 天' },
] as const;

/** What a run passes, with how it stands today. */
function stepsOf(registry: ReadSchedulesResponse, today: readonly Slot[], now: number): Step[] {
  const synced = registry.last_sync_at === null ? null : Date.parse(registry.last_sync_at);
  const enabled = registry.tasks.filter((task) => task.enabled).length;
  const runs = today.flatMap((slot) => (slot.run === null ? [] : [slot.run]));
  const reasons = runs.map(reasonOf);
  const late = reasons.filter((reason) => reason === 'not_started').length;
  const lost = reasons.filter((reason) => reason === 'not_finished' || reason === 'said_failed').length;
  const back = countKind(today, 'back');
  const owed = countKind(today, 'owed');
  const seen = runs.some((run) => run.state !== 'waiting');
  const unseen = { text: '今天还没有记录', state: 'idle' } as const;
  return [
    {
      name: '登记',
      text: synced === null ? '还没对过' : `${enabled} 个任务，${monthDay(synced)} 对过`,
      state: synced === null ? 'unknown' : now - synced > SYNC_LATE_MS ? 'warn' : 'ok',
    },
    {
      name: '到点开始',
      ...(seen
        ? ({
            text: late === 0 ? '今天都按时开始' : `今天 ${late} 次没按时开始`,
            state: late === 0 ? 'ok' : 'warn',
          } as const)
        : unseen),
    },
    {
      name: '做完写回',
      ...(seen
        ? ({ text: lost === 0 ? '开始的都写回了' : `${lost} 次没做成`, state: lost === 0 ? 'ok' : 'warn' } as const)
        : unseen),
    },
    {
      name: '查漏补跑',
      text: owed > 0 ? `${owed} 次等下一个任务来补` : back > 0 ? `今天补回 ${back} 次` : '今天不用补',
      state: owed > 0 ? 'warn' : 'ok',
    },
  ];
}

function RunsPanel({ tasks, now, open }: { tasks: readonly ScheduledTask[]; now: number; open: Open }) {
  const [range, setRange] = useState<RangeChoice>('day');
  const drawing = useMemo(() => {
    const today = dayStart(now);
    const end = nextDay(today);
    // Most of the night is empty: the day starts at six unless something ran earlier.
    const early = slotsBetween(tasks, today, today + 6 * HOUR_MS).length > 0;
    const from = range === 'week' ? dayStart(now, 6) : early ? today : today + 6 * HOUR_MS;
    return timeline({
      label: '助理的定时任务',
      from,
      to: end - 1,
      laneHeight: 30,
      lanes: lanesOf(tasks, from, end, open, (task) => whenNext(task.next_at, now)),
    });
  }, [tasks, now, range, open]);
  return (
    <Panel
      title={range === 'day' ? '今天跑了哪些' : '最近 7 天跑了哪些'}
      note="右边是下一次的时间，灰条是到点以后等了多久"
      span={8}
      aside={<Segmented label="看多久" options={RANGES} value={range} onChange={setRange} size="s" />}
    >
      <Chart drawing={drawing} />
      <Legend items={LEGEND.map((kind) => ({ name: KIND_WORDS[kind], colour: KIND_COLOURS[kind] }))} />
    </Panel>
  );
}

function DaysPanel({ tasks, now, open }: { tasks: readonly ScheduledTask[]; now: number; open: Open }) {
  const drawing = useMemo(() => {
    const days = lastDays(now);
    return matrix({
      label: `每个任务最近 ${DAYS_SHOWN} 天`,
      at: days.map(monthDay),
      every: 3,
      rowHeight: 30,
      rows: tasks.map((task) => ({
        name: taskLabel(task),
        cells: days.map((day) => dayCell(task, day)),
        pickName: () => open({ task: task.task }),
      })),
      pick: (_, column) => open({ day: days[column] ?? dayStart(now) }),
    });
  }, [tasks, now, open]);
  return (
    <Panel title={`最近 ${DAYS_SHOWN} 天`} note="一格是一天，点开看那天的每一次" span={4}>
      <Chart drawing={drawing} />
    </Panel>
  );
}

function CountPanel({ registry, now, open }: { registry: ReadSchedulesResponse; now: number; open: Open }) {
  const days = useMemo(
    () => lastDays(now).map((day) => slotsBetween(registry.tasks, day, nextDay(day))),
    [registry, now],
  );
  const drawing = useMemo(
    () =>
      runColumns(registry, now, { height: 104, pick: (index) => open({ day: lastDays(now)[index] ?? dayStart(now) }) }),
    [registry, now, open],
  );
  const all = days.flat();
  const over = all.filter((slot) => slot.kind === 'ok' || slot.kind === 'back' || slot.kind === 'missed').length;
  const done = countKind(all, 'ok') + countKind(all, 'back');
  return (
    <Figure
      title="每天跑几次"
      number={`${days.at(-1)?.length ?? 0} 次`}
      unit="今天"
      sub={over === 0 ? '还没有跑完的' : `最近 ${DAYS_SHOWN} 天 ${over} 次，做成 ${done} 次`}
      span={3}
    >
      <Chart drawing={drawing} />
    </Figure>
  );
}

function sinceShare(task: ScheduledTask, now: number, open: Open): Share {
  const pick = () => open({ task: task.task });
  const { since, most } = sinceDone(task, now);
  if (since === null) return { name: taskLabel(task), value: 0, text: '还没有记录', fill: 0, colour: 'neutral', pick };
  const fill = most === null || most <= 0 ? 0 : since / most;
  return {
    name: taskLabel(task),
    value: fill,
    fill,
    text: span(since),
    pick,
    ...(most === null ? {} : { sub: `最多 ${span(most)}` }),
    ...(fill >= 1 ? { colour: 'danger' as const } : {}),
  };
}

function SincePanel({ tasks, now, open }: { tasks: readonly ScheduledTask[]; now: number; open: Open }) {
  const drawing = useMemo(
    () => bars({ label: '离上次真正做成多久', columns: 2, parts: tasks.map((task) => sinceShare(task, now, open)) }),
    [tasks, now, open],
  );
  return (
    <Panel title="离上次真正做成多久" note="条满了就是太久没做成" span={6}>
      <Chart drawing={drawing} />
    </Panel>
  );
}

function ReasonsPanel({ tasks, now }: { tasks: readonly ScheduledTask[]; now: number }) {
  const found = useMemo(
    () =>
      slotsBetween(tasks, dayStart(now, DAYS_SHOWN - 1), now + 1).flatMap((slot) => {
        const reason = slot.run === null ? null : reasonOf(slot.run);
        return reason === null ? [] : [{ reason, back: slot.kind === 'back' }];
      }),
    [tasks, now],
  );
  const drawing = useMemo(
    () =>
      bars({
        label: '没按时跑成的原因',
        parts: REASONS.map((reason) => {
          const here = found.filter((each) => each.reason === reason);
          return {
            name: REASON_WORDS[reason],
            value: here.length,
            text: `${here.length} 次`,
            colour: here.length === 0 ? 'neutral' : reason === 'not_started' ? 'warn' : 'danger',
            ...(here.length === 0 ? {} : { sub: `补回 ${here.filter((each) => each.back).length}` }),
          };
        }),
      }),
    [found],
  );
  return (
    <Panel title="没按时跑成的原因" note={`最近 ${DAYS_SHOWN} 天，${found.length} 次`} span={3}>
      <Chart drawing={drawing} />
    </Panel>
  );
}

function SchedulesPage({ registry }: { registry: ReadSchedulesResponse }) {
  const [opened, open] = useState<Opened | null>(null);
  const now = Date.parse(registry.generated_at);
  const tasks = useMemo(
    () =>
      registry.tasks.filter((task) => task.enabled).sort((a, b) => (a.channel ?? '').localeCompare(b.channel ?? '')),
    [registry],
  );
  const today = useMemo(() => slotsBetween(registry.tasks, dayStart(now), nextDay(dayStart(now))), [registry, now]);
  const extra = (['running', 'owed'] as const).filter((kind) => countKind(today, kind) > 0);
  const silent = tasks.filter((task) => task.watched_since === null).length;
  return (
    <>
      <Facts
        items={[
          { name: '登记的任务', value: `${tasks.length} 个，都是助理的` },
          { name: '今天该跑', value: `${today.length} 次` },
          ...(['ok', 'back', 'missed', ...extra, 'later'] as const).map((kind) => ({
            name: KIND_WORDS[kind],
            value: String(countKind(today, kind)),
          })),
          ...(silent === 0 ? [] : [{ name: '还没报到过', value: `${silent} 个` }]),
        ]}
      />
      <Steps label="一次运行怎么走" items={stepsOf(registry, today, now)} />
      <Board>
        <RunsPanel tasks={tasks} now={now} open={open} />
        <DaysPanel tasks={tasks} now={now} open={open} />
      </Board>
      <Board>
        <CountPanel registry={registry} now={now} open={open} />
        <SincePanel tasks={tasks} now={now} open={open} />
        <ReasonsPanel tasks={registry.tasks} now={now} />
      </Board>
      {opened === null ? null : (
        <ScheduleDetail tasks={registry.tasks} opened={opened} now={now} open={open} onClose={() => open(null)} />
      )}
    </>
  );
}

const UNLABELLED = '未标明频道';

function ByChannel({ registry }: { registry: ReadSchedulesResponse }) {
  const [picked, pick] = useState('');
  const channels = [...new Set(registry.tasks.map((task) => task.channel ?? UNLABELLED))].sort();
  // A refresh can retire the last task in the selected channel.
  const active = channels.includes(picked) ? picked : '';
  const shown = useMemo(
    () =>
      active === ''
        ? registry
        : {
            ...registry,
            tasks: registry.tasks.filter((task) => (task.channel ?? UNLABELLED) === active),
          },
    [registry, active],
  );
  return (
    <>
      {channels.some((name) => name !== UNLABELLED) ? (
        <div className="filters">
          <Select<string>
            label="频道"
            showLabel
            value={active}
            options={[{ value: '', label: '全部' }, ...channels.map((name) => ({ value: name, label: name }))]}
            onChange={pick}
            size="s"
          />
        </div>
      ) : null}
      <SchedulesPage registry={shown} />
    </>
  );
}

export function SchedulesView({ now }: { now: Date }) {
  const query = useSchedules();
  const registry = query.data?.registry;
  usePageAge(registry?.generated_at ?? null);
  if (registry === undefined) return <PageUnread query={query} failed="读不到定时任务的登记" />;
  return (
    <>
      <ReadAgain query={query} at={registry.generated_at} now={now} />
      {registry.tasks.length === 0 ? (
        <Empty>还没有登记任何定时任务。</Empty>
      ) : (
        <div>
          <ByChannel registry={registry} />
        </div>
      )}
    </>
  );
}
