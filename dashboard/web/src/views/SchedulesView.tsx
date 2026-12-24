/**
 * 定时任务 (docs/design.md §6.1): the assistant's own scheduled tasks as Personal MCP's registry has them: what ran today,
 * what was missed and made up, and how long each has gone without being done. The tasks are sorted by how often they
 * come (lib/rhythms.ts), and the page can show one such category alone: what comes every day on today's axis, what
 * comes less often and the reminders that come once on an axis of their own (components/ScheduleBoards.tsx). Everything
 * is judged when the registry is read (`generated_at`), so the charts have no clock of their own; only its age in words
 * has one.
 */
import { matrix, monthDay, timeline, type Step } from '@ziyixi/ui-charts';
import { Board, Chart, Facts, Figure, Panel, Steps } from '@ziyixi/ui-charts/react';
import { Segmented, Select } from '@ziyixi/ui-kit';
import { useMemo, useState } from 'react';
import type { ReadSchedulesResponse, ScheduledTask } from '@ziyixi/proto/assistant/records/v1/records_service_wire';
import { useSchedules } from '../api/queries';
import { PageUnread, ReadAgain, usePageAge } from '../components/PageRead';
import { KindLegend, RareBoard, ReasonsPanel, ReminderBoard, SincePanel } from '../components/ScheduleBoards';
import { lanesOf, ScheduleDetail, type Open, type Opened } from '../components/ScheduleDetails';
import { runColumns } from '../components/ScheduleFigure';
import { Empty, Filters } from '../components/ui';
import { byRhythm, RHYTHM_WORDS, RHYTHMS, rhythmOf, type Rhythm } from '../lib/rhythms';
import {
  channelName,
  countKind,
  dayCell,
  dayStart,
  DAYS_SHOWN,
  isOver,
  KIND_WORDS,
  lastDays,
  nextDay,
  nextWords,
  reasonOf,
  slotsBetween,
  taskLabel,
  type Slot,
} from '../lib/schedules';
import { routeHash } from '../router';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** The list is compared with the assistant's own once a week; later than this it did not happen. */
const SYNC_LATE_MS = 9 * DAY_MS;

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

interface DaysProps {
  readonly tasks: readonly ScheduledTask[];
  readonly now: number;
  readonly open: Open;
  /** Names the category beside its tasks; left out where all are of one. */
  readonly group: ((task: ScheduledTask) => string) | undefined;
}

function RunsPanel({ tasks, now, open, group }: DaysProps) {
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
      lanes: lanesOf(tasks, { from, to: end, open, group, note: (task) => nextWords(task, now) }),
    });
  }, [tasks, now, range, open, group]);
  return (
    <Panel
      title={range === 'day' ? '今天跑了哪些' : '最近 7 天跑了哪些'}
      note="右边是下一次的时间，灰条是到点以后等了多久"
      span={8}
      aside={<Segmented label="看多久" options={RANGES} value={range} onChange={setRange} size="s" />}
    >
      <Chart drawing={drawing} />
      <KindLegend />
    </Panel>
  );
}

function DaysPanel({ tasks, now, open, group }: DaysProps) {
  const drawing = useMemo(() => {
    const days = lastDays(now);
    return matrix({
      label: `每个任务最近 ${DAYS_SHOWN} 天`,
      at: days.map(monthDay),
      every: 3,
      rowHeight: 30,
      rows: tasks.map((task) => ({
        ...(group === undefined ? { name: taskLabel(task) } : { name: task.name, group: group(task) }),
        cells: days.map((day) => dayCell(task, day)),
        pickName: () => open({ task: task.task }),
      })),
      pick: (_, column) => open({ day: days[column] ?? dayStart(now) }),
    });
  }, [tasks, now, open, group]);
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

/** The board of what comes every day, and of all tasks together. */
function DayBoards({ registry, open }: { registry: ReadSchedulesResponse; open: Open }) {
  const now = Date.parse(registry.generated_at);
  const today = useMemo(() => slotsBetween(registry.tasks, dayStart(now), nextDay(dayStart(now))), [registry, now]);
  // A reminder that is over stays for the rest of its day.
  const tasks = useMemo(() => {
    const here = new Set(today.map((slot) => slot.task));
    return byRhythm(registry.tasks.filter((task) => task.enabled || (isOver(task) && here.has(task))));
  }, [registry, today]);
  const group = useMemo(
    () => (new Set(tasks.map(rhythmOf)).size > 1 ? (task: ScheduledTask) => RHYTHM_WORDS[rhythmOf(task)] : undefined),
    [tasks],
  );
  // A reminder has one day only, so a row of days says nothing about it.
  const again = useMemo(() => tasks.filter((task) => rhythmOf(task) !== 'once'), [tasks]);
  const extra = (['running', 'owed'] as const).filter((kind) => countKind(today, kind) > 0);
  const silent = tasks.filter((task) => task.watched_since === null).length;
  return (
    <>
      <Facts
        items={[
          { name: '登记的任务', value: `${tasks.filter((task) => task.enabled).length} 个，都是助理的` },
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
        <RunsPanel tasks={tasks} now={now} open={open} group={group} />
        <DaysPanel tasks={again} now={now} open={open} group={group} />
      </Board>
      <Board>
        <CountPanel registry={registry} now={now} open={open} />
        <SincePanel tasks={again} now={now} open={open} span={6} />
        <ReasonsPanel tasks={registry.tasks} now={now} days={DAYS_SHOWN} span={3} />
      </Board>
    </>
  );
}

function SchedulesPage({ registry, rhythm }: { registry: ReadSchedulesResponse; rhythm: Rhythm | undefined }) {
  const [opened, open] = useState<Opened | null>(null);
  const now = Date.parse(registry.generated_at);
  const { tasks } = registry;
  return (
    <>
      {rhythm === 'once' ? (
        <ReminderBoard tasks={tasks} now={now} open={open} />
      ) : tasks.every((task) => !task.enabled) ? (
        <Empty>{rhythm === undefined ? '这里没有在跑的定时任务。' : `没有${RHYTHM_WORDS[rhythm]}跑的任务。`}</Empty>
      ) : rhythm === undefined || rhythm === 'daily' ? (
        <DayBoards registry={registry} open={open} />
      ) : (
        <RareBoard tasks={tasks} now={now} open={open} />
      )}
      {opened === null ? null : (
        <ScheduleDetail tasks={tasks} opened={opened} now={now} open={open} onClose={() => open(null)} />
      )}
    </>
  );
}

const UNLABELLED = '未标明频道';

/**
 * A channel by its name, or, where it is only an id, by the tasks that speak in it: those that run, and first one that
 * comes again, so that a reminder does not rename it.
 */
function channelWords(channel: string, tasks: readonly ScheduledTask[]): string {
  const all = tasks.filter((task) => (task.channel ?? UNLABELLED) === channel);
  const live = all.filter((task) => task.enabled);
  const here = live.length > 0 ? live : all;
  const first = here.find((task) => rhythmOf(task) !== 'once') ?? here[0];
  if (first === undefined || first.channel === undefined || channelName(first) !== undefined) return channel;
  return here.length === 1 ? first.name : `${first.name}等 ${here.length} 个`;
}

/** What the page shows: one category by its address, one channel by hand. */
function Choices({ registry, rhythm }: { registry: ReadSchedulesResponse; rhythm: Rhythm | undefined }) {
  const [picked, pick] = useState('');
  const channels = [...new Set(byRhythm(registry.tasks).map((task) => task.channel ?? UNLABELLED))];
  // A refresh can retire the last task in the selected channel.
  const active = channels.includes(picked) ? picked : '';
  const here = useMemo(
    () => registry.tasks.filter((task) => active === '' || (task.channel ?? UNLABELLED) === active),
    [registry, active],
  );
  const shown = useMemo(
    () => ({ ...registry, tasks: here.filter((task) => rhythm === undefined || rhythmOf(task) === rhythm) }),
    [registry, here, rhythm],
  );
  const enabled = here.filter((task) => task.enabled);
  return (
    <>
      <div className="schedule-choices">
        <Filters
          label="分类"
          items={[
            {
              href: routeHash({ view: 'schedules' }),
              label: '全部',
              count: enabled.length,
              current: rhythm === undefined,
            },
            ...RHYTHMS.map((each) => ({
              href: routeHash({ view: 'schedules', rhythm: each }),
              label: RHYTHM_WORDS[each],
              count: enabled.filter((task) => rhythmOf(task) === each).length,
              current: rhythm === each,
            })),
          ]}
        />
        {channels.length > 1 ? (
          <Select<string>
            label="频道"
            value={active}
            options={[
              { value: '', label: '全部频道' },
              ...channels.map((channel) => ({ value: channel, label: channelWords(channel, registry.tasks) })),
            ]}
            onChange={pick}
            size="s"
          />
        ) : null}
      </div>
      <SchedulesPage key={rhythm ?? 'all'} registry={shown} rhythm={rhythm} />
    </>
  );
}

export function SchedulesView({ rhythm, now }: { rhythm: Rhythm | undefined; now: Date }) {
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
          <Choices registry={registry} rhythm={rhythm} />
        </div>
      )}
    </>
  );
}
