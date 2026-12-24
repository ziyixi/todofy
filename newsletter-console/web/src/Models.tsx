/**
 * 模型: the tokens of every day by model, over the time that is read, and what each step of a run made of them. A step
 * opens in one window; the address holds the time and the open step.
 */
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { bars, columns, history, rangeOf, rangeSpan, type Span } from '@ziyixi/ui-charts';
import { Board, Chart, Detail, Facts, Legend, Panel, RangeBar, Records } from '@ziyixi/ui-charts/react';
import { useMemo, useState } from 'react';
import type { ModelUsageNode } from '@ziyixi/proto/newsletter/ui/v1/model_call_wire';
import type { SummarizeModelUsageResponse } from '@ziyixi/proto/newsletter/ui/v1/newsletter_ui_service_wire';
import type { Overview } from '@ziyixi/proto/newsletter/ui/v1/overview_wire';
import { read, recentDaysQuery, REFETCH_MS } from './api.ts';
import { budgetSeconds, count, nodeNameById, purpose, wholeSeconds } from './format.ts';
import { goTo, modelsHref, openWindow, readTime, runHref, type ModelsPlace } from './route.ts';
import { todayOf } from './runs.ts';
import { datesOf, everyWords, legendIn, RANGES, USUAL } from './times.ts';
import { daysOf } from './today.ts';
import {
  limitBars,
  spanText,
  stepBars,
  stepUsage,
  tokensOf,
  usageFacts,
  usageHistory,
  type StepUsage,
} from './usage.ts';
import { nodeDays } from './windows.ts';

const purposeWords = (node: ModelUsageNode): string =>
  node.max_seconds === undefined
    ? '没有记用时'
    : `一般 ${budgetSeconds(node.median_seconds ?? node.max_seconds)}，最慢 ${budgetSeconds(node.max_seconds)}`;

function StepWindow({ step, overview, onClose }: { step: StepUsage; overview: Overview; onClose: () => void }) {
  const recent = useQuery(recentDaysQuery);
  const drawing = useMemo(() => {
    const days = daysOf(overview.days ?? [], recent.data?.runs ?? []);
    const openRun = ({ id }: { id: string }) => {
      const run = days.find((day) => day.date === id)?.status.run;
      if (run) goTo(runHref(run));
    };
    return columns(nodeDays(days, step.id, openRun));
  }, [overview.days, recent.data, step.id]);
  const rows = step.purposes.map((node, index) => ({
    id: String(index),
    name: purpose(node.purpose) ?? '没有记用途',
    text: purposeWords(node),
    figures: [
      `${count(node.usage?.call_count ?? 0)} 次`,
      node.usage?.failed_count ? `${count(node.usage.failed_count)} 次` : '没有',
      count(tokensOf(node.usage)),
    ],
  }));
  return (
    <Detail title={`${nodeNameById(step.id)}用的模型`} onClose={onClose}>
      <p className="pc-detail-lead">
        这段时间调用 {count(step.calls)} 次，{count(step.tokens)} tokens
        {step.budget ? `，每次限 ${wholeSeconds(step.budget)}` : ''}。
      </p>
      <h3>最近 14 天，这一步每天用了多久</h3>
      {recent.data === undefined ? (
        <p className="muted">{recent.isError ? '暂时读不到。' : '正在读取…'}</p>
      ) : (
        <Chart drawing={drawing} />
      )}
      <h3>按用途</h3>
      <Records label="按用途" figures={['调用', '失败', 'tokens']} groups={[{ title: '这段时间', rows }]} />
    </Detail>
  );
}

interface TimeProps {
  readonly usage: SummarizeModelUsageResponse;
  readonly range: string;
  readonly now: number;
  readonly today: string;
}

function TimePanel({ usage, range, now, today }: TimeProps) {
  const { days } = usage;
  const [grain, setGrain] = useState(1);
  const options = useMemo(() => usageHistory(days ?? [], today), [days, today]);
  const drawing = useMemo(
    () =>
      history({
        ...options,
        height: 210,
        window: rangeSpan(range, now),
        onWindow: (next: Span) => readTime(modelsHref({ time: rangeOf(next) })),
        onGrain: setGrain,
      }),
    [options, range, now],
  );
  return (
    <Panel
      title={`${everyWords(grain)}用了多少 tokens`}
      note={`读入加写出，按型号；点一根柱子只看那${grain === 1 ? '一天' : '几天'}`}
      aside={<Legend items={legendIn(options, rangeSpan(range, now))} />}
    >
      <div className="page-range">
        <RangeBar range={range} now={now} ready={RANGES} onRange={(time) => readTime(modelsHref({ time }))} />
      </div>
      <Chart drawing={drawing} />
    </Panel>
  );
}

function StepPanels({ steps, open }: { steps: readonly StepUsage[]; open: (id: string) => void }) {
  const used = useMemo(() => bars(stepBars(steps, open)), [steps, open]);
  const limits = useMemo(() => limitBars(steps, open), [steps, open]);
  const slow = useMemo(() => bars(limits), [limits]);
  return (
    <>
      <Panel title="花在哪一步" note="点一步看它每天用了多久" span={7}>
        {steps.length === 0 ? <p className="muted">这段时间没有调用模型。</p> : <Chart drawing={used} />}
      </Panel>
      <Panel title="最慢的一次离时限多远" note="时限是最近一次运行定下的" span={5}>
        {limits.parts.length === 0 ? <p className="muted">这段时间没有记下用时。</p> : <Chart drawing={slow} />}
      </Panel>
    </>
  );
}

export function ModelsPage({ time, open, overview }: ModelsPlace & { overview: Overview }) {
  const range = time ?? USUAL;
  const now = Date.parse(overview.generate_time ?? '');
  const { first, last } = datesOf(range, now);
  const query = useQuery({
    queryKey: ['modelUsage', first, last],
    queryFn: () => read.modelUsage(first, last),
    refetchInterval: REFETCH_MS,
    placeholderData: keepPreviousData,
  });
  const usage = query.data;
  const steps = useMemo(() => stepUsage(usage?.nodes ?? []), [usage]);
  const place = useMemo(() => (time === undefined ? {} : { time }), [time]);
  const pick = useMemo(() => (id: string) => openWindow(modelsHref({ ...place, open: id })), [place]);
  if (usage === undefined) {
    return (
      <p className={query.isPending ? 'muted' : 'notice'}>
        {query.isPending ? '正在读取模型用量…' : '模型用量暂时读不到，稍后刷新。'}
      </p>
    );
  }
  const step = steps.find(({ id }) => id === open);
  return (
    <div className="models" aria-busy={query.isPlaceholderData}>
      <Facts items={usageFacts(usage)} />
      <Board>
        <TimePanel usage={usage} range={range} now={now} today={todayOf(overview)} />
        <StepPanels steps={steps} open={pick} />
      </Board>
      <p className="muted small page-note">
        {usage.first_issue_date ? `${spanText(usage)}。` : ''}
        这是每日简报自己记的账，按发刊日算；用订阅的额度时，估算的钱不会真的付。
      </p>
      {step === undefined ? null : (
        <StepWindow step={step} overview={overview} onClose={() => openWindow(modelsHref(place))} />
      )}
    </div>
  );
}
