import { useMemo } from 'react';
import { columns } from '@ziyixi/ui-charts';
import { Chart } from '@ziyixi/ui-charts/react';
import { useRuns } from '../data.ts';
import { span, time } from '../format.ts';
import { runColumns, runLabels } from '../drawings.ts';
import { OUTCOMES } from '../lanes.ts';
import { failureWords, partTitle } from '../names.ts';
import { MINUTE, partsOf, type Run } from '../server.ts';
import { Rows, type Row, type ServerData } from './shared.tsx';

const SHOWN = 14;
const iso = (at: number): string => new Date(at).toISOString();

export const reasonOf = (run: Run): string => failureWords(run.failure, run.exitCode) ?? '报告里没有写原因';

/** How long each run took, oldest first. */
export function Durations({ runs, now }: { runs: readonly Run[]; now: number }) {
  const drawing = useMemo(
    () =>
      columns({
        label: '每次用了多久',
        at: runLabels(runs.map((run) => run.from)),
        series: runColumns(runs, now),
        height: 190,
        format: (value) => span(value * MINUTE),
        note: (index) => {
          const run = runs[index];
          return run === undefined ? undefined : `${time(iso(run.from))} 开始，${OUTCOMES[run.state]}`;
        },
      }),
    [runs, now],
  );
  return <Chart drawing={drawing} />;
}

export function JobDetail({ data, job }: { data: ServerData; job: string }) {
  const { data: read, failed } = useRuns(job, { size: SHOWN });
  const app = data.apps.find((each) => partsOf(each).includes(job));
  const item = app?.jobs.find((each) => each.workload_key === job);
  const runs = useMemo(() => (read ?? []).toReversed(), [read]);
  const last = runs.at(-1);
  const lastFailure = runs.findLast((run) => run.state === 'failed');
  const ended = runs.filter((run) => run.to !== null).map((run) => (run.to ?? run.from) - run.from);
  const usual = ended.toSorted((a, b) => a - b)[Math.floor(ended.length / 2)];
  const rows: Row[] = [
    ...(app === undefined
      ? []
      : [
          {
            key: 'app',
            name: `属于 ${app.name}`,
            values: ['看整个应用'],
            pick: () => data.open({ kind: 'app', key: app.id }),
          },
        ]),
    ...(lastFailure === undefined
      ? []
      : [
          {
            key: 'failure',
            name: '最近一次失败',
            state: 'danger' as const,
            values: [reasonOf(lastFailure), time(iso(lastFailure.from))],
          },
        ]),
    { key: 'success', name: '最近一次成功', values: [time(item?.last_success_time)] },
    ...(usual === undefined ? [] : [{ key: 'usual', name: '一般用时', values: [span(usual)] }]),
  ];
  const words = (): string => {
    if (failed) return '读不到运行记录。';
    if (read === null) return '正在读取运行记录…';
    return lead(last, app === undefined ? job : partTitle(job, app.id), data.now);
  };
  return (
    <>
      <p className="pc-detail-lead">
        {words()}
        {item?.suspended === true ? '平时不排期，只在需要时手动跑。' : ''}
      </p>
      {runs.length === 0 ? null : (
        <>
          <h3>最近 {runs.length} 次用了多久</h3>
          <Durations runs={runs} now={data.now} />
        </>
      )}
      <Rows label="这项任务" rows={rows} />
    </>
  );
}

function lead(last: Run | undefined, name: string, now: number): string {
  if (last === undefined) return `${name}还没有运行记录，跑过一次就会出现在这里。`;
  if (last.state === 'running') return `正在跑，已经 ${span(now - last.from)}。`;
  if (last.to === null) return `最近一次在 ${time(iso(last.from))} 开始，没有看到它怎么结束。`;
  return `最近一次在 ${time(iso(last.from))} 开始，用了 ${span(last.to - last.from)}，${OUTCOMES[last.state]}。`;
}
