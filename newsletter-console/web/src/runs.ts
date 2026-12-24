/** 运行记录: every recorded run as a chart of the days, one line each, and what they come to. Pure functions. */
import type { Fact, HistoryOptions, RecordGroup, RecordRow, Span } from '@ziyixi/ui-charts';
import type { Overview } from '@ziyixi/proto/newsletter/ui/v1/overview_wire';
import type { Dependency, Run } from '@ziyixi/proto/newsletter/ui/v1/run_wire';
import {
  count,
  dependency,
  dependencyState,
  drainState,
  duration,
  issueDate,
  month,
  seconds,
  time,
  trigger,
  UNKNOWN_CATEGORIES,
} from './format.ts';
import { dayMark, deliveryOutcome } from './outcome.ts';
import { dateOf, datesBetween, dayStart, everyWords, inSpan } from './times.ts';
import { endingOf, stateOf } from './today.ts';

const markOf = (run: Run) =>
  dayMark({ run: run.name, run_state: run.state, delivery_state: run.delivery_state, edition: run.edition });

const took = (run: Run): number | undefined => seconds(run.start_time ?? run.create_time, run.end_time);

/** The runs of the time that is read, the newest first as they came. */
export const runsIn = (runs: readonly Run[], span: Span | null): Run[] =>
  runs.filter((run) => inSpan(run.issue_date, span));

const ENDINGS = [
  { name: '发出了', colour: 1, outcome: 'sent' },
  { name: '写好了，没有发出', colour: 'neutral', outcome: 'written' },
  { name: '没有写成', colour: 'danger', outcome: 'stopped' },
  { name: '发出了没有还不确定', colour: 'neutral', outcome: 'unconfirmed' },
] as const;

/** The minutes the runs of each day took together, by how they ended, over every day since the first. */
export function runHistory(
  runs: readonly Run[],
  today: string,
): Pick<HistoryOptions, 'at' | 'to' | 'series' | 'label' | 'format'> {
  const oldest = runs.reduce((first, { issue_date: date = '' }) => (date && date < first ? date : first), today);
  const dates = datesBetween(oldest, today);
  const place = new Map(dates.map((date, index) => [date, index]));
  const series = ENDINGS.map(({ name, colour, outcome }) => {
    const values = dates.map(() => 0);
    for (const run of runs) {
      const at = place.get(run.issue_date ?? '');
      if (
        at !== undefined &&
        deliveryOutcome({ run_state: run.state, edition: run.edition, delivery_state: run.delivery_state }) === outcome
      )
        values[at]! += (took(run) ?? 0) / 60;
    }
    return { name, colour, values };
  });
  const end = new Date(dayStart(today));
  return {
    label: '这段时间的运行用了多少分钟',
    at: dates.map(dayStart),
    to: end.setDate(end.getDate() + 1),
    series: series.filter(({ values }) => values.some(Boolean)),
    format: (value) => `${count(Math.round(value))} 分`,
  };
}

/** The title and the note of that chart, whose columns hold `days` each: more than one is a sum, and not one run. */
export const historyWords = (days: number): { title: string; note: string } => ({
  title: `${everyWords(days)}的运行${days === 1 ? '' : '一共'}用了多久`,
  note: `点一根柱子看${days === 1 ? '那次运行' : '那几天'}；拖下面的窄带换时间`,
});

/** The one run of a day, or nothing when the day had none or several. */
export function onlyRun(runs: readonly Run[], [from, to]: Span): Run | undefined {
  const found = runsIn(runs, [from, to]);
  return found.length === 1 ? found[0] : undefined;
}

/** 手动，写好了，没有发出: a run that was not the day's own says so first, or a test looks like a failed issue. */
function rowWords(run: Run): string {
  const { trigger: begun = 'scheduled' } = run;
  return begun === 'scheduled' ? endingOf(run) : `${trigger(begun)}，${endingOf(run)}`;
}

const tokens = (run: Run): number => (run.usage?.input_tokens ?? 0) + (run.usage?.output_tokens ?? 0);

/** One line a run under its month; the bar is its time beside the longest of them. */
export function runRows(runs: readonly Run[], open: (run: Run) => void): RecordGroup[] {
  const longest = Math.max(...runs.map((run) => took(run) ?? 0), 1);
  const row = (run: Run): RecordRow => {
    const elapsed = took(run);
    return {
      id: run.name ?? '',
      state: stateOf(markOf(run).tone),
      name: issueDate(run.issue_date, true),
      text: rowWords(run),
      ...(elapsed === undefined ? {} : { size: elapsed / longest }),
      figures: [
        elapsed === undefined ? '' : duration(elapsed),
        run.usage?.call_count ? `${count(run.usage.call_count)} 次` : '',
        tokens(run) > 0 ? count(tokens(run)) : '',
      ],
      pick: () => open(run),
    };
  };
  const months = new Map<string, Run[]>();
  for (const run of runs) {
    const name = (run.issue_date ?? '').slice(0, 7);
    months.set(name, [...(months.get(name) ?? []), run]);
  }
  return [...months].map(([title, members]) => ({
    title: month(title),
    note: `${members.length} 次`,
    rows: members.map(row),
  }));
}

/** The line under the bar: the newest run, and what waits or needs a look now. */
export function runFacts(overview: Overview, runs: readonly Run[]): Fact[] {
  const { service, latest_run: run } = overview;
  const facts: Fact[] = [];
  if (run) facts.push({ name: issueDate(run.issue_date), value: endingOf(run) });
  if (runs.length > 0) facts.push({ name: `${issueDate(runs.at(-1)?.issue_date)}以来`, value: `${runs.length} 次` });
  const waiting = [
    { name: '排队', value: service?.queued_count },
    { name: '进行中', value: service?.inflight_count },
  ];
  facts.push(...waiting.filter(({ value }) => value).map(({ name, value }) => ({ name, value: `${value} 次` })));
  if (service?.unknown_count) facts.push({ name: '结果没有确认', value: unknownWords(overview) });
  return facts;
}

/** 采编记录 1，邮件投递 2: which records do not say how they ended. */
function unknownWords({ service }: Overview): string {
  const kinds = Object.entries(service?.unknown_category_counts ?? {}).filter(([, many]) => many > 0);
  return kinds.length === 0
    ? `${service?.unknown_count ?? 0} 条`
    : kinds.map(([kind, many]) => `${UNKNOWN_CATEGORIES[kind] ?? kind} ${many} 条`).join('，');
}

/** The engine itself: whether it works, and whether it takes new runs. */
export function serviceRows(overview: Overview): RecordGroup {
  const healthy = overview.service?.worker_healthy;
  const drain = drainState(overview.service?.drain_state);
  return {
    title: '引擎',
    rows: [
      {
        id: 'worker',
        name: '后台进程',
        state: healthy === undefined ? 'unknown' : healthy ? 'ok' : 'danger',
        text: healthy === undefined ? '还不知道' : healthy ? '正常' : '不正常',
      },
      { id: 'drain', name: '接收新的运行', state: stateOf(drain.tone), text: drain.label },
    ],
  };
}

/** What a run or the last days called outside the engine, one line each; `codes` where there is room for the errors'. */
export function interfaceRows(dependencies: readonly Dependency[], title: string, codes: boolean): RecordGroup {
  return {
    title,
    rows: dependencies.map((item) => {
      const word = dependencyState(item.state, item.call_count);
      const failed = item.failed_count ? `失败 ${item.failed_count} 次` : word.label;
      return {
        id: item.kind ?? '',
        name: dependency(item.kind).name,
        state: stateOf(word.tone),
        text: `${failed}${codes && item.error_code ? `（${item.error_code}）` : ''}`,
        figures: [
          item.call_count ? `${count(item.call_count)} 次` : '',
          item.last_call_time ? time(item.last_call_time) : '',
        ],
      };
    }),
  };
}

export const todayOf = (overview: Overview): string => dateOf(Date.parse(overview.generate_time ?? ''));
