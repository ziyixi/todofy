import { useMemo } from 'react';
import type { Flow } from '@ziyixi/proto/flows/ui/v1/flow_pb';
import type { Run, RunDay } from '@ziyixi/proto/flows/ui/v1/run_pb';
import { columns, bars, type ColumnSeries, type Share } from '@ziyixi/ui-charts';
import { Chart, Facts, Legend, Panel, useDayClock } from '@ziyixi/ui-charts/react';
import { ProgressBar, dayOf, shiftDay } from '@ziyixi/ui-kit';
import { at, cost, dayText, duration, spanDays } from './model.ts';

export function Totals({ days, count }: { days: readonly RunDay[]; count: number }) {
  const [now] = useDayClock();
  const today = dayOf(new Date(now));
  const first = shiftDay(today, 1 - count);
  const selected = days.filter((d) => d.day >= first && d.day <= today);
  const total = selected.reduce(
    (a, d) => ({
      done: a.done + d.doneCount,
      quiet: a.quiet + d.quietCount,
      failed: a.failed + d.failedCount,
      running: a.running + d.runningCount,
      price: a.price + d.costUsd,
    }),
    { done: 0, quiet: 0, failed: 0, running: 0, price: 0 },
  );
  return (
    <Facts
      items={[
        {
          name: '最近 ' + String(count) + ' 天跑了',
          value: String(total.done + total.quiet + total.failed + total.running) + ' 次',
        },
        { name: '已完成', value: String(total.done) + ' 次' },
        { name: '没打扰你', value: String(total.quiet) + ' 次' },
        { name: '运行中', value: String(total.running) + ' 次' },
        { name: '没跑完', value: String(total.failed) + ' 次' },
        { name: '模型费用', value: cost(total.price) },
      ]}
    />
  );
}

export function ByDay({
  days,
  count,
  span = 12,
  onDay,
}: {
  days: readonly RunDay[];
  count: number;
  span?: number;
  onDay?: (day: string) => void;
}) {
  const [now] = useDayClock();
  const axis = useMemo(() => spanDays(dayOf(new Date(now)), count), [count, now]);
  const series = useMemo(() => {
    const named = new Map(days.map((d) => [d.day, d]));
    const values = (key: 'doneCount' | 'quietCount' | 'failedCount' | 'runningCount') =>
      axis.map((day) => named.get(day)?.[key] ?? 0);
    return (
      [
        { name: '已完成', colour: 2, values: values('doneCount') },
        { name: '没打扰你', colour: 8, values: values('quietCount') },
        { name: '运行中', colour: 1, values: values('runningCount') },
        { name: '没跑完', colour: 'danger', values: values('failedCount') },
      ] satisfies ColumnSeries[]
    ).filter((item) => item.values.some((value) => value > 0));
  }, [days, axis]);
  const chart = useMemo(
    () =>
      columns({
        label: '每天的运行次数',
        at: axis.map(dayText),
        series,
        height: 138,
        every: count === 7 ? 1 : 7,
        title: (i) => axis[i] ?? '',
        ...(onDay
          ? {
              pick: (i: number) => {
                const day = axis[i];
                if (day) onDay(day);
              },
            }
          : {}),
      }),
    [axis, count, series, onDay],
  );
  return (
    <Panel span={span} title="每天跑了几次">
      {series.length ? (
        <>
          <Legend items={series} />
          <Chart drawing={chart} />
        </>
      ) : (
        <p className="muted">这段时间还没有运行</p>
      )}
    </Panel>
  );
}

export function Costs({ flows, span = 3 }: { flows: readonly Flow[]; span?: number }) {
  const total = flows.reduce((sum, f) => sum + f.costLastThirtyDaysUsd, 0);
  const paid = flows.filter((f) => f.costLastThirtyDaysUsd > 0 || f.limits?.modelUsdPerThirtyDays);
  return (
    <Panel span={span} title="近 30 天模型费用">
      <strong className="big-cost">{cost(total)}</strong>
      {paid.map((f) => {
        const max = f.limits?.modelUsdPerThirtyDays ?? 0;
        return (
          <div className="cost-meter" key={f.name}>
            <div>
              <span>{f.title}</span>
              <span>
                {cost(f.costLastThirtyDaysUsd)}
                {max > 0 && ' / ' + cost(max)}
              </span>
            </div>
            {max > 0 && (
              <ProgressBar
                label={f.title + '近 30 天费用'}
                max={max}
                value={Math.min(max, f.costLastThirtyDaysUsd)}
                valueText={cost(f.costLastThirtyDaysUsd)}
              />
            )}
          </div>
        );
      })}
      <p className="muted">按模型标价计算</p>
    </Panel>
  );
}

export function SlowSteps({ runs, flows }: { runs: readonly Run[]; flows: readonly Flow[] }) {
  const parts = useMemo(() => {
    const result: Share[] = [];
    for (const run of runs) {
      const flow = flows.find((f) => run.name.startsWith(f.name + '/runs/'));
      for (const step of run.steps) {
        const start = at(step.startTime),
          end = at(step.endTime);
        if (start === undefined || end === undefined) continue;
        const spec = flow?.steps.find((s) => s.step === step.step);
        result.push({
          name: spec?.title || step.step,
          value: end - start,
          text: duration(end - start),
          colour: spec?.app === 'books' ? 3 : spec?.app === 'tasks' ? 2 : 4,
          rows: [{ name: '流程', value: flow?.title ?? run.title }],
        });
      }
    }
    return result.sort((a, b) => b.value - a.value).slice(0, 5);
  }, [runs, flows]);
  const chart = useMemo(() => bars({ label: '最近运行的步骤耗时', parts }), [parts]);
  return (
    <Panel span={4} title="哪一步最久" note="各流程最近一次运行">
      {parts.length > 0 ? <Chart drawing={chart} /> : <p className="muted">还没有已结束的步骤</p>}
    </Panel>
  );
}
