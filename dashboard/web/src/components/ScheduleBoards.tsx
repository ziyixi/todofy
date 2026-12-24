/**
 * The boards of 定时任务 for what does not come every day: a day's axis would be empty most of the time, so these show
 * the last four weeks and what comes next on one axis. The two small panels are shared with the page's daily board.
 */
import { bars, timeline, type Share } from '@ziyixi/ui-charts';
import { Board, Chart, Facts, Legend, Panel } from '@ziyixi/ui-charts/react';
import { useMemo } from 'react';
import type { ScheduledTask } from '@ziyixi/proto/assistant/records/v1/records_service_wire';
import { byRhythm } from '../lib/rhythms';
import {
  countKind,
  dayStart,
  isOver,
  KIND_WORDS,
  nextDay,
  nextWords,
  REASON_WORDS,
  reasonOf,
  sinceDone,
  slotsBetween,
  span,
  taskLabel,
  type Kind,
  type Reason,
} from '../lib/schedules';
import { KIND_COLOURS, lanesOf, type Open } from './ScheduleDetails';
import { Empty } from './ui';

/** The registry answers the runs of the last 28 days. */
const WEEKS_DAYS = 28;
const LEGEND: readonly Kind[] = ['ok', 'back', 'missed', 'later'];
const REASONS: readonly Reason[] = ['not_started', 'not_finished', 'said_failed'];

export function KindLegend() {
  return <Legend items={LEGEND.map((kind) => ({ name: KIND_WORDS[kind], colour: KIND_COLOURS[kind] }))} />;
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

interface BoardProps {
  readonly tasks: readonly ScheduledTask[];
  readonly now: number;
  readonly open: Open;
}

export function SincePanel({ tasks, now, open, span: width }: BoardProps & { readonly span: number }) {
  const drawing = useMemo(
    () => bars({ label: '离上次真正做成多久', columns: 2, parts: tasks.map((task) => sinceShare(task, now, open)) }),
    [tasks, now, open],
  );
  return (
    <Panel title="离上次真正做成多久" note="条满了就是太久没做成" span={width}>
      <Chart drawing={drawing} />
    </Panel>
  );
}

/** Why runs of the last `days` days were not simply done on time. */
export function ReasonsPanel({
  tasks,
  now,
  days,
  span: width,
}: Omit<BoardProps, 'open'> & { readonly days: number; readonly span: number }) {
  const found = useMemo(
    () =>
      slotsBetween(tasks, dayStart(now, days - 1), now + 1).flatMap((slot) => {
        const reason = slot.run === null ? null : reasonOf(slot.run);
        return reason === null ? [] : [{ reason, back: slot.kind === 'back' }];
      }),
    [tasks, now, days],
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
    <Panel title="没按时跑成的原因" note={`最近 ${days} 天，${found.length} 次`} span={width}>
      <Chart drawing={drawing} />
    </Panel>
  );
}

/** The latest of the tasks' next times; `now` without one. */
const lastNext = (tasks: readonly ScheduledTask[], now: number): number =>
  Math.max(now, ...tasks.flatMap(({ next_at }) => (next_at === null ? [] : [Date.parse(next_at)])));

/** What comes every week, month or year. */
export function RareBoard({ tasks: all, now, open }: BoardProps) {
  const tasks = useMemo(() => byRhythm(all.filter((task) => task.enabled)), [all]);
  const drawing = useMemo(() => {
    // Before the first report nothing is known: the axis starts there when that is less than four weeks ago.
    const watched = tasks.flatMap(({ watched_since }) => (watched_since === null ? [] : [Date.parse(watched_since)]));
    const from = Math.max(dayStart(now, WEEKS_DAYS - 1), dayStart(Math.min(now, ...watched)));
    const to = nextDay(dayStart(lastNext(tasks, now)));
    return timeline({
      label: '最近四周和下一次',
      from,
      to: to - 1,
      laneHeight: 30,
      lanes: lanesOf(tasks, { from, to, open, note: (task) => nextWords(task, now) }),
    });
  }, [tasks, now, open]);
  const past = slotsBetween(tasks, dayStart(now, WEEKS_DAYS - 1), now + 1);
  const next = tasks.filter((task) => task.next_at !== null).sort((a, b) => lastNext([a], 0) - lastNext([b], 0))[0];
  const silent = tasks.filter((task) => task.watched_since === null).length;
  return (
    <>
      <Facts
        items={[
          { name: '登记的任务', value: `${tasks.length} 个` },
          ...(next === undefined ? [] : [{ name: '下一个', value: `${nextWords(next, now)} ${next.name}` }]),
          { name: '最近四周该跑', value: `${past.length} 次` },
          ...(['back', 'missed'] as const).map((kind) => ({
            name: KIND_WORDS[kind],
            value: String(countKind(past, kind)),
          })),
          ...(silent === 0 ? [] : [{ name: '还没报到过', value: `${silent} 个` }]),
        ]}
      />
      <Board>
        <Panel title="最近四周和下一次" note="右边是下一次的时间，点名字看它做什么" span={12}>
          <Chart drawing={drawing} />
          <KindLegend />
        </Panel>
      </Board>
      <Board>
        <SincePanel tasks={tasks} now={now} open={open} span={8} />
        <ReasonsPanel tasks={tasks} now={now} days={WEEKS_DAYS} span={4} />
      </Board>
    </>
  );
}

/** The reminders that come once: those still to come first, then the ones of the last four weeks. */
export function ReminderBoard({ tasks: all, now, open }: BoardProps) {
  const { waiting, over } = useMemo(() => {
    const at = (task: ScheduledTask) => Date.parse(task.once_at ?? '');
    return {
      waiting: all.filter((task) => task.enabled).sort((a, b) => at(a) - at(b)),
      // One that was called off before its time has no run, and nothing to show.
      over: all.filter((task) => isOver(task) && task.runs.length > 0).sort((a, b) => at(b) - at(a)),
    };
  }, [all]);
  const drawing = useMemo(() => {
    const tasks = [...waiting, ...over];
    const dues = slotsBetween(tasks, 0, Number.POSITIVE_INFINITY).map((slot) => slot.due);
    const from = dayStart(Math.min(now, ...dues));
    const to = nextDay(dayStart(Math.max(now, ...dues)));
    return timeline({
      label: '一次性提醒',
      from,
      to: to - 1,
      laneHeight: 30,
      lanes: lanesOf(tasks, {
        from,
        to,
        open,
        note: (task) => nextWords(task, now),
        ...(waiting.length > 0 && over.length > 0
          ? { group: (task: ScheduledTask) => (task.enabled ? '等着' : '过去了') }
          : {}),
      }),
    });
  }, [waiting, over, now, open]);
  if (waiting.length + over.length === 0)
    return <Empty>没有一次性的提醒。对助理说「周五下午三点提醒我……」，就会记在这里。</Empty>;
  // One told a few minutes early counts, and so does one that was set again since.
  const past = slotsBetween(all, 0, Number.POSITIVE_INFINITY);
  const next = waiting[0];
  return (
    <>
      <Facts
        items={[
          { name: '等着的', value: `${waiting.length} 个` },
          ...(next === undefined ? [] : [{ name: '下一个', value: `${nextWords(next, now)} ${next.name}` }]),
          { name: '最近四周提醒过', value: `${countKind(past, 'ok') + countKind(past, 'back')} 个` },
          { name: '漏了', value: String(countKind(past, 'missed')) },
        ]}
      />
      <Board>
        <Panel title="一次性提醒" note="到点提醒一次就结束，点名字看内容" span={12}>
          <Chart drawing={drawing} />
          <KindLegend />
        </Panel>
      </Board>
    </>
  );
}
