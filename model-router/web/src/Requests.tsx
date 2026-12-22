/**
 * The 请求 page: how many calls there were over the ninety days that are kept, the time and the filters to read, and
 * under them every call of that time as one line. A call opens in one window whose address can be kept.
 */
import { count, rangeOf } from '@ziyixi/ui-charts';
import { Board, Chart, Facts, Legend, Panel, RangeBar, Records } from '@ziyixi/ui-charts/react';
import { Button, Segmented } from '@ziyixi/ui-kit';
import { useMemo, useState } from 'react';
import type { Model } from '@ziyixi/proto/modelrouter/inference/v1/inference_wire';
import type { UsageDetail } from '@ziyixi/proto/modelrouter/inference/v1/console_wire';
import type { RouterApi } from './api';
import { Failure, Loading } from './components';
import { calls as callWords, failureBars, featureBars, namingOf } from './drawings';
import { dollars, percent } from './format';
import { Filters } from './Filters';
import type { PlaygroundDraft } from './Playground';
import { useKeptUsage, useRequests, useUsageDetail } from './queries';
import { RequestDetail } from './RequestDetail';
import {
  callHistory,
  callLegend,
  chosen,
  explained,
  isShort,
  RANGES,
  recordGroups,
  timeOf,
  within,
  type Calls,
  type Cut,
  type RequestFilters,
} from './requests';
import { addUp, type Counts } from './usage';

const CUTS = [
  { value: 'app', label: '按应用' },
  { value: 'model', label: '按模型' },
  { value: 'state', label: '按结果' },
] as const satisfies readonly { value: Cut; label: string }[];

function factsOf(all: Counts) {
  return [
    { name: '这段时间', value: callWords(all) },
    { name: '没有成功', value: `${count(all.failures)} 次，${percent(all.calls ? all.failures / all.calls : 0)}` },
    { name: 'API 费用估算', value: dollars(all.cost) },
    ...(all.subscriptionCalls ? [{ name: '其中订阅', value: `${count(all.subscriptionCalls)} 次，不另外付费` }] : []),
    { name: 'token', value: `读入 ${count(all.input)}，写出 ${count(all.output)}` },
  ];
}

/** What the calls of the time were for and why some ended without a result. */
function Why({ detail, month }: { detail: UsageDetail; month: boolean }) {
  const failures = useMemo(() => failureBars(detail.failures ?? []), [detail]);
  const features = useMemo(() => featureBars(detail.features ?? []), [detail]);
  const note = month ? '只算最近 31 天' : undefined;
  return (
    <>
      <Panel title="为什么没有成功" {...(note === undefined ? {} : { note })}>
        {detail.failures?.length ? <Chart drawing={failures} /> : <p className="muted small">这段时间都成功了。</p>}
      </Panel>
      {detail.features?.some(({ feature }) => feature) && (
        <Panel title="用来做什么" {...(note === undefined ? {} : { note })}>
          <Chart drawing={features} />
        </Panel>
      )}
    </>
  );
}

function List({ api, calls }: { api: RouterApi; calls: Calls }) {
  const { filters, days, hours } = calls;
  const time = timeOf(filters);
  const [from, to] = time;
  const { app, model, state } = filters;
  const list = useRequests(api, { from, to, app, model, state });
  const records = list.data?.pages.flatMap((page) => page.requests ?? []) ?? [];
  const shown = within(chosen(isShort(time) ? (hours ?? []) : days, filters), time);
  return (
    <Panel title="每一次" note="点开看内容。细条越满，比这个应用平时越慢">
      <div aria-busy={list.isFetching}>
        {list.isPending && <Loading>正在读取请求…</Loading>}
        {list.error && <Failure error={list.error} retry={() => void list.refetch()} />}
        {list.data && !records.length && <p className="muted small">这段时间里没有这样的请求。</p>}
        {records.length > 0 && (
          <Records label="每一次请求" figures={['用时', '费用']} groups={recordGroups(records, shown, calls)} />
        )}
        {list.hasNextPage && (
          <div className="request-more">
            <Button disabled={list.isFetching} onClick={() => void list.fetchNextPage()}>
              再看 30 条
            </Button>
          </div>
        )}
      </div>
    </Panel>
  );
}

export function Requests({
  api,
  models,
  filters,
  onFilter,
  selectedName,
  onSelect,
  onCopy,
}: {
  api: RouterApi;
  models: readonly Model[];
  filters: RequestFilters;
  onFilter: (value: RequestFilters) => void;
  selectedName?: string;
  onSelect: (name?: string) => void;
  onCopy: (draft: PlaygroundDraft) => void;
}) {
  const [cut, setCut] = useState<Cut>('app');
  const usage = useKeptUsage(api, filters.now);
  const time = timeOf(filters);
  const [from, to] = explained(time);
  const { app, model } = filters;
  const detail = useUsageDetail(api, { from, to, ...(app ? { app } : {}), ...(model ? { model } : {}) });
  const calls = useMemo((): Calls | null => {
    const days = usage.data?.buckets;
    if (usage.data === undefined) return null;
    const hours = detail.data?.buckets;
    const { speeds = [] } = usage.data;
    const naming = namingOf(days ?? [], models);
    return { days: days ?? [], ...(hours === undefined ? {} : { hours }), speeds, filters, naming, cut };
  }, [usage.data, detail.data, filters, models, cut]);
  const drawing = useMemo(
    () => calls && callHistory(calls, (window) => onFilter({ ...filters, range: rangeOf(window) })),
    [calls, filters, onFilter],
  );
  const shown = calls && within(chosen(isShort(time) ? (calls.hours ?? []) : calls.days, filters), time);
  return (
    <>
      <h1 className="visually-hidden">请求</h1>
      {usage.isPending && <Loading>正在读取用量…</Loading>}
      {usage.error && <Failure error={usage.error} retry={() => void usage.refetch()} />}
      {calls && drawing && shown && (
        <div aria-busy={usage.isFetching || detail.isFetching}>
          <Facts items={factsOf(addUp(shown))} />
          <Board>
            <Panel
              title={isShort(time) ? '每小时多少次调用' : '每天多少次调用'}
              aside={<Segmented<Cut> label="按什么分" size="s" options={CUTS} value={cut} onChange={setCut} />}
            >
              <div className="request-choice">
                <RangeBar
                  range={filters.range}
                  now={filters.now}
                  ready={RANGES}
                  onRange={(range) => onFilter({ ...filters, range })}
                />
                <Filters filters={filters} models={models} buckets={calls.days} onChange={onFilter} />
              </div>
              <Chart drawing={drawing} />
              <div className="request-legend">
                <Legend items={callLegend(calls)} />
              </div>
            </Panel>
            <div className="request-list">
              <List api={api} calls={calls} />
            </div>
            <div className="request-why">
              {detail.error && <Failure error={detail.error} retry={() => void detail.refetch()} />}
              {detail.data && <Why detail={detail.data} month={from !== time[0]} />}
            </div>
          </Board>
        </div>
      )}
      {selectedName !== undefined && (
        <RequestDetail
          key={selectedName}
          name={selectedName}
          api={api}
          models={models}
          speeds={usage.data?.speeds ?? []}
          onClose={() => onSelect()}
          onCopy={onCopy}
        />
      )}
    </>
  );
}
