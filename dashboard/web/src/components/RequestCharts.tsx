/**
 * 请求追踪's charts (docs/design.md "Requests"): how many there were over everything kept, with the time the page reads on
 * it, and beside it which service ran them and how long they took. A click in either of the two narrows the page to it.
 */
import { bars, columns, history, rangeOf, type Share } from '@ziyixi/ui-charts';
import { Chart, Legend, Panel, RangeBar } from '@ziyixi/ui-charts/react';
import { Button } from '@ziyixi/ui-kit';
import { useMemo, useState } from 'react';
import type { CountRequestsResponse } from '@ziyixi/proto/traces/query/v2/traces_query_service_wire';
import type { Reg } from '../lib/registry';
import {
  BAND_WORDS,
  dayBins,
  FIRST_RANGE,
  hourBins,
  requestName,
  serviceName,
  took,
  type Asked,
} from '../lib/requests';
import type { RequestsRoute } from '../router';
import { Empty } from './ui';

/** What a click changes of the address; undefined takes a condition away. */
export type Narrow = (change: Omit<RequestsRoute, 'view'>) => void;

export interface Shown {
  readonly reg: Reg;
  readonly route: RequestsRoute;
  readonly counts: CountRequestsResponse;
  readonly narrow: Narrow;
}

const times = (count: number): string => `${count.toLocaleString('en-US')} 次`;

const LEGEND = [
  { name: '成功', colour: 1 },
  { name: '失败', colour: 'danger' },
] as const;

/** Everything kept with the time that is read, by the hour when that is short. `now` is the start of the hour. */
export function HistoryPanel({
  route,
  counts,
  narrow,
  span,
  now,
  note,
}: Omit<Shown, 'reg'> & { span: Asked['span']; now: number; note: string }) {
  const drawing = useMemo(() => {
    const detail = hourBins(counts, span);
    return history({
      label: detail === null ? '每天多少次请求' : '每小时多少次请求',
      ...dayBins(counts, now),
      window: span,
      onWindow: (next) => narrow({ time: rangeOf(next) }),
      height: 190,
      cut: true,
      ...(detail === null ? {} : { detail }),
    });
  }, [counts, span, now, narrow]);
  return (
    <Panel
      title="一共多少次"
      note="点一根柱子只看那一段；拖下面那条窄带，换成别的时间"
      aside={<Legend items={LEGEND} />}
    >
      <div className="requests-range">
        <RangeBar
          range={route.time ?? FIRST_RANGE}
          now={now}
          note={note}
          onRange={(time) => narrow({ time: time === FIRST_RANGE ? undefined : time })}
        />
      </div>
      <Chart drawing={drawing} />
    </Panel>
  );
}

/** What a row of the two lists beside the history says of its requests; when only the failed are read, no word of it. */
function shareOf(
  name: string,
  { request_count, failed_count }: { request_count: number; failed_count: number },
  { failed, other }: { failed: boolean; other: boolean },
): Share {
  return {
    name,
    value: request_count,
    text: times(request_count),
    ...(failed || failed_count === 0 ? {} : { sub: `失败 ${failed_count}` }),
    ...(other ? { colour: 'neutral' as const } : failed ? { colour: 'danger' as const } : {}),
  };
}

const longest = (ms: number) => [{ name: '最长一次', value: took(ms) }];

/** The first screen holds these and how long they took; the rest are one click away. */
const LISTED = 8;

/** The services by how much they ran; of a chosen one, what it ran. */
export function ServicesPanel({ reg, route, counts, narrow }: Shown) {
  const [all, setAll] = useState(false);
  const { service, doing } = route;
  const failed = route.state === 'failed';
  const parts = useMemo(() => {
    if (service === undefined)
      return counts.services.map((each) => ({
        ...shareOf(serviceName(reg, each.service), each, { failed, other: false }),
        rows: longest(each.max_ms),
        pick: () => narrow({ service: each.service }),
      }));
    return counts.names.map((each) => {
      const chosen = doing === each.name;
      return {
        ...shareOf(requestName(each), each, { failed, other: doing !== undefined && !chosen }),
        rows: longest(each.max_ms),
        pick: () => narrow({ doing: chosen ? undefined : each.name }),
      };
    });
  }, [reg, counts, service, doing, failed, narrow]);
  const shown = useMemo(() => bars({ label: '哪个服务', parts: all ? parts : parts.slice(0, LISTED) }), [parts, all]);
  return (
    <Panel
      title={service === undefined ? '哪个服务' : `${serviceName(reg, service)}做了什么`}
      note={service === undefined ? '点一个只看它' : '点一样只看它，再点一次放开'}
      aside={
        service === undefined ? null : (
          <Button size="s" onClick={() => narrow({ service: undefined, doing: undefined })}>
            全部服务
          </Button>
        )
      }
    >
      {parts.length === 0 ? <Empty>这段时间没有。</Empty> : <Chart drawing={shown} />}
      {parts.length > LISTED && !all ? (
        <div className="requests-more">
          <Button size="s" onClick={() => setAll(true)}>
            另外 {parts.length - LISTED} 个
          </Button>
        </div>
      ) : null}
    </Panel>
  );
}

/** How long they took, from milliseconds to minutes. */
export function DurationsPanel({ route, counts, narrow }: Omit<Shown, 'reg'>) {
  const { took: chosen } = route;
  const drawing = useMemo(() => {
    const bands = counts.durations.flatMap(({ duration, ...tally }) =>
      duration === null ? [] : [{ duration, ...tally }],
    );
    const selected = bands.findIndex(({ duration }) => duration === chosen);
    return columns({
      label: '用了多久',
      at: bands.map(({ duration }) => BAND_WORDS[duration].short),
      title: (index) => (bands[index] === undefined ? '' : BAND_WORDS[bands[index].duration].whole),
      series: [
        { name: '成功', values: bands.map((each) => each.request_count - each.failed_count), colour: 1 },
        { name: '失败', values: bands.map((each) => each.failed_count), colour: 'danger' },
      ],
      height: 132,
      every: 1,
      ...(selected === -1 ? {} : { selected }),
      pick: (index) => narrow({ took: index === selected ? undefined : bands[index]?.duration }),
    });
  }, [counts, chosen, narrow]);
  return (
    <Panel title="用了多久" note="下面写的是最多多久；点一根只看它，再点一次放开">
      <Chart drawing={drawing} />
    </Panel>
  );
}
