/**
 * The 模型 page: where the money of this budget cycle went, what each day cost, and how fast and reliable the calls are. Hovering
 * names a mark, a click opens it in one window whose address can be kept (opened.ts).
 */
import { useQuery } from '@tanstack/react-query';
import { count, type Step } from '@ziyixi/ui-charts';
import { Board, Chart, Facts, Legend, Panel, Steps } from '@ziyixi/ui-charts/react';
import { Segmented } from '@ziyixi/ui-kit';
import { useMemo, useState } from 'react';
import type { Model } from '@ziyixi/proto/modelrouter/inference/v1/inference_wire';
import type { RouterApi } from './api';
import { Failure, Loading } from './components';
import { calls, dailySpend, speedBars, spendRing, viewOf, type View } from './drawings';
import { percent, time } from './format';
import { providerName } from './names';
import { openThing, useOpened } from './opened';
import { UsageWindow } from './UsageDetail';
import { addUp, cycleBuckets, cycleFrom, DAYS_READ, isFull, partsOf, type Budget, type Split } from './usage';

function budgetStep(view: View): Pick<Step, 'text' | 'state'> {
  const { cycle } = view;
  const named = (budgets: readonly Budget[], name: (key: string) => string) =>
    budgets.map((budget) => ({ ...budget, name: name(budget.key) }));
  const all = [
    ...(cycle.cap === undefined
      ? []
      : [{ name: '总额', cap: cycle.cap, used: cycle.total.cost, forecast: cycle.forecast }]),
    ...named(cycle.callers, (key) => view.nameOf('app', key)),
    ...named(cycle.providers, providerName),
  ];
  const which = (some: typeof all) => (some.length === 1 ? some[0]?.name : `${some.length} 项`);
  const full = all.filter(isFull);
  if (full.length) return { text: `${which(full)}到上限`, state: 'danger' };
  if (all.some(({ used }) => used === undefined)) return { text: '有一项没读到', state: 'unknown' };
  const soon = all.filter(({ forecast = 0, cap }) => forecast > cap);
  return soon.length ? { text: `${which(soon)}期末会超`, state: 'warn' } : { text: '都没超', state: 'ok' };
}

function modelStep(models: readonly Model[]): Pick<Step, 'text' | 'state'> {
  if (!models.length) return { text: '还没读到', state: 'unknown' };
  const missing = models.filter((model) => !model.configured).length;
  const ready = `${count(models.length - missing)} 个可用`;
  return missing ? { text: `${ready}，${count(missing)} 个没接上`, state: 'warn' } : { text: ready, state: 'ok' };
}

/** 今天 15:20, or the date before it. */
function sinceWords(at: string, now: number): string {
  const words = time(at);
  const [today = ''] = time(new Date(now).toISOString()).split(' ');
  return words.startsWith(today) ? `今天${words.slice(today.length)}` : ` ${words}`;
}

/** The budget's day, which is a UTC one; in the hours when it is not the reader's day, it says so. */
function budgetDay(now: number): string {
  const date = new Date(now);
  return date.getUTCDate() === date.getDate() ? '今天' : '今天（UTC）';
}

/** Failing more often than this today shows on the strip. */
const OFTEN = 0.05;

function stepsOf(view: View): Step[] {
  const { cycle, buckets, models, speeds } = view;
  const apps = partsOf(cycleBuckets(buckets, cycle), 'app').length;
  const today = addUp(buckets.filter((bucket) => Date.parse(bucket.time ?? '') === cycle.days.at(-1)));
  const day = budgetDay(cycle.now);
  const last = speeds
    .map((speed) => speed.last_start_time ?? '')
    .sort()
    .at(-1);
  return [
    { name: '应用提交', text: `${count(apps)} 个应用`, state: apps ? 'ok' : 'idle', pick: () => openThing('calls') },
    { name: '预算检查', ...budgetStep(view), pick: () => openThing('budget') },
    { name: '分配模型', ...modelStep(models), pick: () => openThing('models') },
    {
      name: '调用',
      text: today.calls
        ? `${day} ${calls(today)}${today.failures ? `，失败 ${count(today.failures)}` : ''}`
        : `${day}还没有`,
      state: !today.calls ? 'idle' : today.failures / today.calls > OFTEN ? 'warn' : 'ok',
      pick: () => openThing('speed'),
    },
    {
      name: '记账',
      text: last ? `到${sinceWords(last, cycle.now)}` : '最近 7 天没有',
      state: last ? 'ok' : 'idle',
      href: '#/requests',
    },
  ];
}

function factsOf({ cycle }: View) {
  const { total, start, end } = cycle;
  return [
    { name: '本期请求', value: calls(total) },
    { name: '失败', value: percent(total.calls ? total.failures / total.calls : 0) },
    ...(total.subscriptionCalls
      ? [{ name: '其中订阅', value: `${count(total.subscriptionCalls)} 次，不另外付费` }]
      : []),
    { name: '本期预算', value: `${time(new Date(start).toISOString())} 起` },
    { name: '下次重置', value: time(new Date(end).toISOString()) },
  ];
}

const SPLITS = [
  { value: 'app', label: '按应用' },
  { value: 'model', label: '按模型' },
] as const satisfies readonly { value: Split; label: string }[];

function Charts({ view }: { view: View }) {
  const [split, setSplit] = useState<Split>('app');
  const ring = useMemo(() => spendRing(view, split), [view, split]);
  const days = useMemo(() => dailySpend(view, split), [view, split]);
  const speeds = useMemo(() => speedBars(view), [view]);
  const legend = partsOf(view.buckets, split)
    .filter((part) => part.cost > 0)
    .map((part) => ({ name: view.nameOf(split, part.id), colour: view.colourOf(split, part.id) }));
  return (
    <Board>
      <Panel
        title="本期费用花在哪"
        note={split === 'app' ? '条是用掉了自己上限的多少，竖线是照最近 7 天的速度到期末' : '条是占本期费用的比例'}
        aside={<Segmented<Split> label="费用怎么分" size="s" options={SPLITS} value={split} onChange={setSplit} />}
      >
        <Chart drawing={ring} />
      </Panel>
      <Panel
        title="每天的费用"
        note={`最近 ${view.cycle.days.length} 天，按 UTC 日；都在虚线以下，这一期就不会超`}
        span={8}
        aside={<Legend items={legend} />}
      >
        <Chart drawing={days} />
      </Panel>
      <Panel title="快慢和失败" note="最近 7 天，一半的调用在这个时间内完成" span={4}>
        {view.speeds.length ? <Chart drawing={speeds} /> : <p className="muted small">最近 7 天没有调用。</p>}
      </Panel>
    </Board>
  );
}

export function Overview({ api, models }: { api: RouterApi; models: readonly Model[] }) {
  const opened = useOpened();
  const usage = useQuery({
    queryKey: ['router-usage', 'summary'],
    queryFn: async () => {
      const summary = await api.getUsage(DAYS_READ);
      if (!summary.cycle_start_time || !summary.cycle_end_time) throw new Error('未收到预算周期，请刷新后重试。');
      return summary;
    },
  });
  const view = useMemo(
    () =>
      usage.data &&
      viewOf(cycleFrom(usage.data, usage.dataUpdatedAt), {
        buckets: usage.data.buckets ?? [],
        speeds: usage.data.speeds ?? [],
        models,
      }),
    [usage.data, usage.dataUpdatedAt, models],
  );
  return (
    <>
      <h1 className="visually-hidden">模型</h1>
      {usage.isPending && <Loading>正在读取用量…</Loading>}
      {usage.error && <Failure error={usage.error} retry={() => void usage.refetch()} />}
      {view && (
        <div className="kept" aria-busy={usage.isRefetching}>
          <Facts items={factsOf(view)} />
          <Steps label="一次调用经过的步骤" items={stepsOf(view)} />
          <Charts view={view} />
          {opened && <UsageWindow opened={opened} api={api} view={view} />}
        </div>
      )}
    </>
  );
}
