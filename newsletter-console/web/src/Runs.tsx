/**
 * 运行记录: the time that is read, how long the runs in it took and how they ended, then one line a run. A run opens in
 * one window with its steps on a clock; the address holds the time and the open run.
 */
import { useQuery } from '@tanstack/react-query';
import { history, rangeOf, rangeSpan, timeline, type Span } from '@ziyixi/ui-charts';
import { Board, Chart, Detail, Facts, Legend, Panel, RangeBar, Records, StateMark } from '@ziyixi/ui-charts/react';
import { Button } from '@ziyixi/ui-kit';
import { useMemo, useState } from 'react';
import type { Overview } from '@ziyixi/proto/newsletter/ui/v1/overview_wire';
import type { Run } from '@ziyixi/proto/newsletter/ui/v1/run_wire';
import { read, runQuery, REFETCH_MS } from './api.ts';
import { count, duration, idOf, issueDate, seconds, short, trigger } from './format.ts';
import { dayMark } from './outcome.ts';
import { issueHref, openWindow, readTime, runHref, runsHref, type RunsPlace } from './route.ts';
import {
  historyWords,
  interfaceRows,
  onlyRun,
  runFacts,
  runHistory,
  runRows,
  runsIn,
  serviceRows,
  todayOf,
} from './runs.ts';
import { legendIn, RANGES, USUAL } from './times.ts';
import { endingOf, lanesOf, sentTime, stateOf } from './today.ts';

/** How many lines the page draws at first, and how many more each time. */
const FIRST = 10;
const MORE = 30;

const NO_RUNS: readonly Run[] = [];

function RunWindow({ id, overview, onClose }: { id: string; overview: Overview; onClose: () => void }) {
  const query = useQuery(runQuery(`runs/${id}`));
  const run = query.data;
  const sent = sentTime(run, overview.latest_edition);
  const drawing = useMemo(() => {
    const lanes = run?.nodes ? lanesOf(run, sent, query.dataUpdatedAt, () => undefined) : null;
    return lanes && timeline(lanes);
  }, [run, sent, query.dataUpdatedAt]);
  if (run === undefined) {
    return (
      <Detail title="这次运行" onClose={onClose}>
        <p className="muted">{query.isError ? '这次运行暂时读不到。' : '正在读取…'}</p>
      </Detail>
    );
  }
  const mark = dayMark({ run: run.name, run_state: run.state, delivery_state: run.delivery_state });
  const words = [
    endingOf(run, sent),
    run.end_time && `用了 ${duration(seconds(run.start_time, run.end_time))}`,
    run.usage?.call_count && `调用模型 ${count(run.usage.call_count)} 次`,
  ].filter(Boolean);
  return (
    <Detail title={`${issueDate(run.issue_date, true)}，${trigger(run.trigger)}`} onClose={onClose}>
      <p className="pc-detail-lead">
        <StateMark state={stateOf(mark.tone)} />
        {words.join('，')}。
      </p>
      {drawing ? <Chart drawing={drawing} /> : <p className="muted">这次运行没有逐步的记录。</p>}
      <p className="detail-links">
        <a href={runHref(run.name)}>运行详情</a>
        {run.edition ? <a href={issueHref(run.edition)}>读这一期</a> : null}
      </p>
    </Detail>
  );
}

interface TimeProps {
  readonly runs: readonly Run[];
  readonly overview: Overview;
  readonly range: string;
  readonly span: Span | null;
  readonly found: number;
  readonly open: (run: Run) => void;
}

function TimePanel({ runs, overview, range, span, found, open }: TimeProps) {
  const today = todayOf(overview);
  const options = useMemo(() => runHistory(runs, today), [runs, today]);
  const [days, setDays] = useState(1);
  const drawing = useMemo(() => {
    const onWindow = (next: Span) => readTime(runsHref({ time: rangeOf(next) }));
    return history({
      ...options,
      window: span,
      onWindow,
      onGrain: setDays,
      pick: (part) => {
        const only = onlyRun(runs, part);
        if (only === undefined) onWindow(part);
        else open(only);
      },
    });
  }, [options, runs, span, open]);
  return (
    <Panel {...historyWords(days)} aside={<Legend items={legendIn(options, span)} />}>
      <div className="page-range">
        <RangeBar
          range={range}
          now={Date.parse(overview.generate_time ?? '')}
          ready={RANGES}
          note={`${found} 次`}
          onRange={(time) => readTime(runsHref({ time }))}
        />
      </div>
      <Chart drawing={drawing} />
    </Panel>
  );
}

function RunsPanel({ runs, open }: { runs: readonly Run[]; open: (run: Run) => void }) {
  const [shown, setShown] = useState(FIRST);
  const groups = useMemo(() => runRows(runs.slice(0, shown), open), [runs, shown, open]);
  return (
    <Panel title="每一次运行" span={8}>
      {runs.length === 0 ? (
        <p className="muted">这段时间没有运行。</p>
      ) : (
        <Records label="每一次运行" figures={['用时', '模型调用', 'tokens']} groups={groups} />
      )}
      {shown < runs.length ? (
        <p className="feed-more">
          <Button onClick={() => setShown(shown + MORE)}>再看 {Math.min(MORE, runs.length - shown)} 次</Button>
        </p>
      ) : null}
    </Panel>
  );
}

function EnginePanel({ overview }: { overview: Overview }) {
  const called = overview.dependencies ?? [];
  // The archive's row counts every copy it holds, not the newest run's (newsletter/src/newsletter/console_archive.py).
  const isArchive = ({ kind }: { kind?: string }) => kind === 'notes_archive';
  const groups = [
    serviceRows(overview),
    interfaceRows(
      called.filter((each) => !isArchive(each)),
      '外部接口，最近一次运行',
      false,
    ),
    interfaceRows(called.filter(isArchive), '存档，全部', false),
  ];
  return (
    <Panel title="引擎和它调用的接口" span={4}>
      <Records label="引擎和它调用的接口" groups={groups} />
      <p className="muted small page-note">
        引擎版本 <code>{short(overview.engine_revision)}</code>，内容配置{' '}
        <code>{short(overview.config?.active_revision)}</code>
      </p>
    </Panel>
  );
}

const openRunAt = (time: string | undefined) => (run: Run) =>
  openWindow(runsHref({ ...(time === undefined ? {} : { time }), open: idOf(run.name) }));

export function RunsPage({ time, open, overview }: RunsPlace & { overview: Overview }) {
  const list = useQuery({ queryKey: ['runs'], queryFn: read.runs, refetchInterval: REFETCH_MS });
  const runs = list.data?.runs ?? NO_RUNS;
  const range = time ?? USUAL;
  const now = Date.parse(overview.generate_time ?? '');
  const span = useMemo(() => rangeSpan(range, now), [range, now]);
  const found = useMemo(() => runsIn(runs, span), [runs, span]);
  const pick = useMemo(() => openRunAt(time), [time]);
  return (
    <div className="runs">
      <Facts items={runFacts(overview, runs)} />
      {list.data === undefined ? (
        <p className={list.isPending ? 'muted' : 'notice'}>
          {list.isPending ? '正在读取运行记录…' : '运行记录暂时读不到，稍后刷新。'}
        </p>
      ) : null}
      <Board>
        {runs.length > 0 ? (
          <>
            <TimePanel {...{ runs, overview, range, span, found: found.length }} open={pick} />
            <RunsPanel key={range} runs={found} open={pick} />
          </>
        ) : null}
        {list.isSuccess && runs.length === 0 ? (
          <Panel title="每一次运行" span={8}>
            <p className="muted">还没有运行过。</p>
          </Panel>
        ) : null}
        <EnginePanel overview={overview} />
      </Board>
      {open === undefined ? null : (
        <RunWindow
          id={open}
          overview={overview}
          onClose={() => openWindow(runsHref(time === undefined ? {} : { time }))}
        />
      )}
    </div>
  );
}
