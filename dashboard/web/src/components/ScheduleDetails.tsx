/** What 定时任务 opens: one task (its last runs, then its rule) or one day (every time on one axis). */
import {
  clock,
  columns,
  monthDay,
  timeline,
  type Colour,
  type Drawing,
  type TimelineLane,
  type TimelineRun,
} from '@ziyixi/ui-charts';
import { Chart, Detail, DetailRows } from '@ziyixi/ui-charts/react';
import { useMemo } from 'react';
import { useTaskText } from '../api/queries';
import type { ScheduledTask } from '@ziyixi/proto/assistant/records/v1/records_service_wire';
import {
  channelName,
  everyText,
  kindOf,
  KIND_WORDS,
  MAKE_UP_WORDS,
  minutesOf,
  nextDay,
  REASON_WORDS,
  reasonOf,
  REMINDER_DUE,
  slotsBetween,
  taskLabel,
  span,
  whenNext,
  type Kind,
  type Slot,
} from '../lib/schedules';

const MINUTE_MS = 60_000;
const RUNS_SHOWN = 28;
const ROWS_SHOWN = 6;

export const KIND_COLOURS: Readonly<Record<Kind, Colour>> = {
  ok: 'ok',
  back: 'warn',
  missed: 'danger',
  owed: 'warn',
  running: 1,
  later: 'neutral',
};

/** Which window is open: a task's, or a day's (its first moment). */
export type Opened = { readonly task: string } | { readonly day: number };
export type Open = (opened: Opened) => void;

/** How a run went, in one line. */
function runWords({ run, kind }: Slot): string {
  if (run === null) return KIND_WORDS[kind];
  const reason = reasonOf(run);
  if (kind === 'missed' || kind === 'owed') return reason === null ? KIND_WORDS[kind] : REASON_WORDS[reason];
  if (run.started_at === null) return KIND_WORDS[kind];
  const started = clock(Date.parse(run.started_at));
  return run.finished_at === null
    ? `${started} 开始，还在跑`
    : `${started} 开始，${clock(Date.parse(run.finished_at))} 做完`;
}

/** A slot on a time axis: a dot at its time; one that started late has a grey bar for the wait, then its dot. */
function marksOf(slot: Slot, pick: () => void): TimelineRun[] {
  const { task, due, kind, run } = slot;
  const title = `${taskLabel(task)} ${monthDay(due)} ${clock(due)}`;
  const colour = KIND_COLOURS[kind];
  const tip = { title, rows: [{ name: KIND_WORDS[kind], value: runWords(slot), colour }] };
  const waited = kind === 'back' && run !== null ? minutesOf(run, due).waited : null;
  if (waited !== null && waited > 0) {
    const started = due + waited * MINUTE_MS;
    const note = `到点以后等了 ${span(waited * MINUTE_MS)}`;
    return [
      { from: due, to: started, colour: 'quiet', tip: { title, note }, pick },
      { from: started, to: started, colour, size: 5.5, tip, pick },
    ];
  }
  const shape = kind === 'missed' || kind === 'owed' ? 'diamond' : 'dot';
  return [{ from: due, to: due, colour, shape, size: kind === 'later' ? 4 : 5.5, tip, pick }];
}

/** Group names longer than this take the lanes' own room. */
const GROUP_NAME_MAX = 8;

interface Lanes {
  readonly from: number;
  readonly to: number;
  readonly open: Open;
  /** The words at a lane's right end. */
  readonly note?: (task: ScheduledTask) => string;
  /** What the lanes stand together by; their channel when left out. */
  readonly group?: ((task: ScheduledTask) => string) | undefined;
}

/** A lane for each task over `from`–`to`. */
export function lanesOf(tasks: readonly ScheduledTask[], { from, to, open, note, group }: Lanes): TimelineLane[] {
  return tasks.map((task) => {
    const pick = () => open({ task: task.task });
    const channel = channelName(task);
    // Group short channels beside their tasks. The chart clips row names on narrow screens but not group labels.
    const named =
      group !== undefined
        ? { group: group(task), name: task.name }
        : channel !== undefined && channel.length <= GROUP_NAME_MAX
          ? { group: channel, name: task.name }
          : { name: taskLabel(task) };
    return {
      ...named,
      pick,
      runs: slotsBetween([task], from, to).flatMap((slot) => marksOf(slot, pick)),
      ...(note === undefined ? {} : { note: note(task) }),
    };
  });
}

/** Minutes each of the last runs waited and ran; the limit only where a run came near it, else it would flatten them. */
function runColumns(task: ScheduledTask, slots: readonly Slot[], now: number): { drawing: Drawing; near: boolean } {
  const parts = slots.map(({ run }) => (run === null ? { waited: null, ran: null } : minutesOf(run, now)));
  const near = Math.max(0, ...parts.map((part) => (part.waited ?? 0) + (part.ran ?? 0))) > task.valid_minutes / 3;
  const limit = { value: task.valid_minutes, name: `最晚 ${span(task.valid_minutes * MINUTE_MS)}` };
  const drawing = columns({
    label: `${task.name}最近每次多久做完`,
    at: slots.map((slot) => monthDay(slot.due)),
    series: [
      { name: '等开始', values: parts.map((part) => part.waited), colour: 'neutral' },
      { name: '在跑', values: parts.map((part) => part.ran), colour: 1 },
    ],
    height: 190,
    format: (value) => `${Math.round(value)} 分`,
    note: (index) => {
      const slot = slots[index];
      return slot === undefined || slot.kind === 'ok' ? undefined : `${KIND_WORDS[slot.kind]}：${runWords(slot)}`;
    },
    ...(near ? { max: task.valid_minutes * 1.15, reference: limit } : {}),
  });
  return { drawing, near };
}

function TaskInstructions({ task, missing }: { task: string; missing: string }) {
  const query = useTaskText(task);
  return (
    <section aria-label="执行内容">
      <h3>执行内容</h3>
      {query.isPending ? (
        <p className="muted">正在读取执行内容…</p>
      ) : query.isError ? (
        <p role="status">暂时读不到执行内容。</p>
      ) : query.data.text ? (
        <p className="plain">{query.data.text}</p>
      ) : (
        <p className="muted">{missing}</p>
      )}
    </section>
  );
}

/** How the last runs went, each by how long after its time it was done. */
function RunsChart({ task, shown, now }: { task: ScheduledTask; shown: readonly Slot[]; now: number }) {
  const { drawing, near } = useMemo(() => runColumns(task, shown, now), [task, shown, now]);
  return (
    <>
      <p className="pc-detail-lead">
        最近 {shown.length} 次，每次到点以后过了多久做完。灰的在等开始，蓝的在跑
        {near ? '，虚线是最晚该做完的时候' : ''}。
      </p>
      <Chart drawing={drawing} />
    </>
  );
}

/**
 * What a reminder comes to, in a sentence: when it comes, else how its last time went. That one may still be ahead by
 * some minutes, for it may be told early.
 */
function reminderWords(task: ScheduledTask, now: number): string {
  if (task.next_at !== null) return `${whenNext(task.next_at, now)} 提醒，只这一次。`;
  const run = task.runs.at(-1);
  if (run === undefined) return '这个提醒取消了。';
  const [due, kind] = [Date.parse(run.due_at), kindOf(run)];
  const went = kind === 'later' ? REMINDER_DUE : runWords({ task, due, kind, run });
  return `${monthDay(due)} ${clock(due)} 的提醒：${went}。`;
}

function TaskDetail({ task, now }: { task: ScheduledTask; now: number }) {
  const once = task.once_at !== undefined;
  const shown = useMemo(
    () =>
      slotsBetween([task], 0, now + 1)
        .filter((slot) => slot.kind !== 'later' && slot.run !== null)
        .slice(-RUNS_SHOWN),
    [task, now],
  );
  return (
    <>
      {once ? (
        <p className="pc-detail-lead">{reminderWords(task, now)}</p>
      ) : shown.length === 0 ? (
        <p className="pc-detail-lead">还没有记录。它第一次报「开始」以后，每次都会记在这里。</p>
      ) : (
        <RunsChart task={task} shown={shown} now={now} />
      )}
      <TaskInstructions task={task.task} missing={once ? '只有标题，没有另写内容。' : '这个任务还没有保存执行内容。'} />
      <div className="pc-detail-columns">
        <div>
          <h3>怎么登记的</h3>
          <DetailRows
            items={[
              ['频道', task.channel ?? '未标明频道'],
              ['时间', everyText(task)],
              ...(once ? [] : [['下一次', whenNext(task.next_at, now)] as const]),
              ['多久没开始算漏', span(task.grace_minutes * MINUTE_MS)],
              ['漏了怎么补', MAKE_UP_WORDS[task.make_up] ?? task.make_up],
              ['最晚什么时候做完', `到点后 ${span(task.valid_minutes * MINUTE_MS)}`],
            ]}
          />
        </div>
        {once ? null : (
          <div>
            <h3>最近几次</h3>
            <DetailRows
              items={shown
                .slice(-ROWS_SHOWN)
                .reverse()
                .map((slot) => [`${monthDay(slot.due)} ${clock(slot.due)}，${KIND_WORDS[slot.kind]}`, runWords(slot)])}
            />
          </div>
        )}
      </div>
    </>
  );
}

function DayDetail({ tasks, day, open }: { tasks: readonly ScheduledTask[]; day: number; open: Open }) {
  const end = nextDay(day);
  const slots = useMemo(() => slotsBetween(tasks, day, end), [tasks, day, end]);
  const drawing = useMemo(() => {
    const here = tasks.filter((task) => slots.some((slot) => slot.task === task));
    return timeline({
      label: `${monthDay(day)} 的每次运行`,
      from: day,
      to: end - 1,
      laneHeight: 26,
      lanes: lanesOf(here, { from: day, to: end, open }),
    });
  }, [tasks, slots, day, end, open]);
  if (slots.length === 0) return <p className="pc-detail-lead">这天没有要跑的，或者还没有记录。</p>;
  return (
    <>
      <Chart drawing={drawing} />
      <h3>每一次</h3>
      <DetailRows
        items={slots.map((slot) => [
          `${clock(slot.due)} ${taskLabel(slot.task)}`,
          slot.run === null ? KIND_WORDS.later : `${KIND_WORDS[slot.kind]}，${runWords(slot)}`,
        ])}
      />
    </>
  );
}

/** The one window over the page: picking inside it changes its content. */
export function ScheduleDetail({
  tasks,
  opened,
  now,
  open,
  onClose,
}: {
  tasks: readonly ScheduledTask[];
  opened: Opened;
  now: number;
  open: Open;
  onClose: () => void;
}) {
  if ('day' in opened) {
    return (
      <Detail title={`${monthDay(opened.day)} 这一天`} onClose={onClose}>
        <DayDetail tasks={tasks} day={opened.day} open={open} />
      </Detail>
    );
  }
  const task = tasks.find((each) => each.task === opened.task);
  if (task === undefined) return null;
  return (
    <Detail title={task.name} onClose={onClose}>
      <TaskDetail task={task} now={now} />
    </Detail>
  );
}
