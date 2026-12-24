import { useMemo } from 'react';
import { clock, monthDay } from '@ziyixi/ui-charts';
import { useRuns } from '../data.ts';
import { span } from '../format.ts';
import { dayCells, outcome } from '../lanes.ts';
import { dayAfter, dayStart } from '../links.ts';
import { RUNS_READ_MAX } from '../../../worker/src/limits.ts';
import { Durations, reasonOf } from './JobDetail.tsx';
import { Rows, type Row, type ServerData } from './shared.tsx';

/** Failures written out: a job that failed all day says why in the first of them. */
const FAILURES = 12;

/** One day of a job, from its cell in the grid of days: every run, and why the failed ones failed. */
export function JobDay({ data, job, day }: { data: ServerData; job: string; day: string }) {
  const start = dayStart(day);
  const { data: read, failed: unread } = useRuns(job, { since: start });
  const runs = useMemo(() => (read ?? []).filter((run) => run.from < dayAfter(start)).toReversed(), [read, start]);
  const failures = runs.filter((run) => run.state === 'failed');
  const words = (): string => {
    if (unread) return '读不到运行记录。';
    if (read === null) return '正在读取运行记录…';
    if (runs.length > 0) return `${monthDay(start)} 跑了 ${dayCells(runs, [start])[0]?.text ?? ''}。`;
    // One read returns a job's newest runs, this many at most.
    const lost = read.length >= RUNS_READ_MAX;
    return lost ? `${monthDay(start)} 以后跑了太多次，读不到这一天了。` : `${monthDay(start)} 没有运行记录。`;
  };
  const rest = failures.length - FAILURES;
  const rows: Row[] = [
    ...failures.slice(0, FAILURES).map((run) => ({
      key: String(run.from),
      name: `${clock(run.from)} ${outcome(run)}`,
      state: 'danger' as const,
      values: [reasonOf(run), ...(run.to === null ? [] : [`用了 ${span(run.to - run.from)}`])],
    })),
    ...(rest > 0 ? [{ key: 'rest', name: `还有 ${String(rest)} 次失败`, values: [] }] : []),
    { key: 'job', name: '看最近几次', values: [], pick: () => data.open({ kind: 'job', key: job }) },
  ];
  return (
    <>
      <p className="pc-detail-lead">{words()}</p>
      {runs.length === 0 ? null : (
        <>
          <h3>这一天每次用了多久</h3>
          <Durations runs={runs} now={data.now} />
        </>
      )}
      <Rows label="这一天" rows={rows} />
    </>
  );
}
