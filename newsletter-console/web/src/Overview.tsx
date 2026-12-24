/**
 * The first screen: the newest issue beside the way its leads went, the run on a clock and the last 14 days. A step or
 * a mark opens one window with the details (TodayDetail.tsx); the address holds what is open.
 */
import { useQuery } from '@tanstack/react-query';
import { columns, flow, timeline, type Step } from '@ziyixi/ui-charts';
import { Board, Chart, Facts, Panel, Steps } from '@ziyixi/ui-charts/react';
import { useMemo } from 'react';
import type { Overview } from '@ziyixi/proto/newsletter/ui/v1/overview_wire';
import type { Run } from '@ziyixi/proto/newsletter/ui/v1/run_wire';
import { inProgress, recentDaysQuery } from './api.ts';
import { count, issueDate } from './format.ts';
import { Paper } from './Paper.tsx';
import { modelsHref, openToday, runHref, runsHref, type Opened } from './route.ts';
import {
  daysOf,
  factsOf,
  flowOf,
  flowTotal,
  lanesOf,
  minutesOf,
  publishedOf,
  sentTime,
  stepsOf,
  STEP_NAMES,
  type Day,
} from './today.ts';
import { TodayDetail } from './TodayDetail.tsx';

/** Why there is nothing to draw yet. A run that has just started comes with the next read of the days. */
function missingWords(failed: boolean, read: boolean): string {
  if (read) return '还没有读到这次运行';
  return failed ? '暂时读不到' : '正在读取';
}

const waitingSteps = (text: string): Step[] => STEP_NAMES.map((name) => ({ name, text, state: 'unknown' }));

function Missing({ words }: { words: string }) {
  return <p className="muted">{words}。</p>;
}

function FlowPanel({ run, missing }: { run: Run | undefined; missing: string }) {
  const options = useMemo(() => (run?.funnel ? flowOf(run, openToday) : null), [run]);
  const drawing = useMemo(() => options && flow(options), [options]);
  const printed = publishedOf(run).length;
  let title = '线索怎么变成一期';
  if (run?.funnel && !inProgress(run)) {
    const countText = `${count(flowTotal(run))} 条线索`;
    if (run.state === 'failed' || run.state === 'blocked') title = countText + '，没有写成一期';
    else title = `${countText}怎么变成${printed > 0 ? ` ${printed} 条` : '一期'}`;
  }
  return (
    <Panel
      title={title}
      note="左边是搜集的方向；候选之后的几条放大了画，不然看不见"
      span={7}
      aside={<a href="#/sources">来源</a>}
    >
      {drawing ? <Chart drawing={drawing} /> : null}
      {drawing || !run ? null : (
        <p className="muted">{inProgress(run) ? '线索还在整理。' : '这次运行没有留下线索的去向。'}</p>
      )}
      {run ? null : <Missing words={missing} />}
    </Panel>
  );
}

interface ClockProps {
  readonly run: Run | undefined;
  readonly sent: string | undefined;
  readonly now: number;
  readonly missing: string;
}

function ClockPanel({ run, sent, now, missing }: ClockProps) {
  const drawing = useMemo(() => {
    const options = run?.nodes ? lanesOf(run, sent, now, openToday) : null;
    return options && timeline(options);
  }, [run, sent, now]);
  return (
    <Panel
      title="这次运行"
      note={run ? `${issueDate(run.issue_date, true)}，每个方向和每一条各画一段` : '每一步用了多久'}
      span={7}
      aside={run ? <a href={runHref(run.name)}>运行详情</a> : null}
    >
      {drawing ? <Chart drawing={drawing} /> : null}
      {drawing || !run ? null : <p className="muted">这次运行还没有开始。</p>}
      {run ? null : <Missing words={missing} />}
    </Panel>
  );
}

function DaysPanel({ days, read, missing }: { days: readonly Day[]; read: boolean; missing: string }) {
  const drawing = useMemo(() => columns(minutesOf(days, openToday)), [days]);
  return (
    <Panel
      title={`最近 ${days.length} 天的用时`}
      note="红色为没有写成，灰色为写好但未确认发出"
      span={5}
      aside={
        <span className="panel-links">
          <a href={modelsHref({ time: '7d' })}>模型</a>
          <a href={runsHref()}>运行记录</a>
        </span>
      }
    >
      {read ? <Chart drawing={drawing} /> : <Missing words={missing} />}
    </Panel>
  );
}

const NO_DAYS: NonNullable<Overview['days']> = [];
const NO_RUNS: readonly Run[] = [];

export function OverviewPage({ overview, open }: { overview: Overview; open: Opened | undefined }) {
  const recent = useQuery(recentDaysQuery);
  const runs = recent.data?.runs ?? NO_RUNS;
  const statuses = overview.days ?? NO_DAYS;
  const days = useMemo(() => daysOf(statuses, runs), [statuses, runs]);
  const newest = overview.latest_run;
  const run = runs.find((each) => each.name === newest?.name);
  const edition = overview.latest_edition;
  const sent = sentTime(run, edition);
  // A failed refresh keeps the charts of the last good read.
  const read = recent.data !== undefined;
  const missing = missingWords(recent.isError, read);
  return (
    <div className="today">
      <Facts items={factsOf(overview)} />
      {newest ? (
        <Steps label="从线索到一期" items={run ? stepsOf(run, edition, openToday) : waitingSteps(missing)} />
      ) : null}
      <Board>
        <Paper edition={edition} stories={runs.find((each) => each.name === edition?.run)?.stories ?? []} />
        <FlowPanel run={run} missing={missing} />
        <ClockPanel run={run} sent={sent} now={run?.end_time ? 0 : recent.dataUpdatedAt} missing={missing} />
        <DaysPanel days={days} read={read} missing={missing} />
      </Board>
      {open ? <TodayDetail what={open} now={recent.dataUpdatedAt} {...{ days, run, edition, read, missing }} /> : null}
    </div>
  );
}
