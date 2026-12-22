/**
 * 请求追踪 `#/requests` (docs/design.md "Requests"): what every service ran, how long it took and what failed. The reader
 * chooses the time first, over everything kept, then a service, how long or the failed ones, and opens one line to see
 * where its time went. The address holds the choice. It is what the trace store keeps: names, times and states, never
 * what a request was about.
 */
import { HOUR, type Fact } from '@ziyixi/ui-charts';
import { Facts } from '@ziyixi/ui-charts/react';
import { useCallback, useMemo, useState } from 'react';
import type { CountRequestsResponse } from '@ziyixi/proto/traces/query/v2/traces_query_service_wire';
import { toApiError } from '../api/client';
import { useRequestCounts, useRequests } from '../api/queries';
import { DurationsPanel, HistoryPanel, ServicesPanel, type Narrow } from '../components/RequestCharts';
import { RequestDetail } from '../components/RequestDetails';
import { ListPanel, type Opened } from '../components/RequestList';
import { Button, Notice } from '../components/ui';
import { formatRelative } from '../lib/format';
import type { Reg } from '../lib/registry';
import { askedOf, serviceName, took, totalOf, type Tally } from '../lib/requests';
import { routeHash, type RequestsRoute } from '../router';

/** The longest request under the conditions, named by its service when none is chosen. */
function longest(reg: Reg, counts: CountRequestsResponse, { service, doing }: RequestsRoute): string | null {
  const all = service === undefined ? counts.services : counts.names.filter(({ name }) => name === (doing ?? name));
  const [first] = all.toSorted((a, b) => b.max_ms - a.max_ms);
  if (first === undefined) return null;
  return 'service' in first ? `${serviceName(reg, first.service)}，${took(first.max_ms)}` : took(first.max_ms);
}

function facts(reg: Reg, route: RequestsRoute, counts: CountRequestsResponse, total: Tally): Fact[] {
  const { requests, failed } = total;
  const share = requests === 0 ? 0 : (failed / requests) * 100;
  const slowest = longest(reg, counts, route);
  const failures = failed === 0 ? '没有' : `${failed.toLocaleString('en-US')} 次`;
  return [
    ...(route.state === 'failed'
      ? [{ name: '失败', value: failures }]
      : [
          { name: '请求', value: `${requests.toLocaleString('en-US')} 次` },
          { name: '失败', value: failed === 0 ? failures : `${failures}，${share.toFixed(1)}%` },
        ]),
    ...(route.service === undefined ? [{ name: '服务', value: `${counts.services.length} 个` }] : []),
    ...(slowest === null ? [] : [{ name: '最长一次', value: slowest }]),
  ];
}

export function RequestsView({ registry, route, now }: { registry: Reg; route: RequestsRoute; now: Date }) {
  const [opened, setOpened] = useState<Opened | null>(null);
  const { time, service, doing, state, took: band } = route;
  // What is asked moves on with the hour; the charts repaint when their answer changes, not with the clock.
  const hour = Math.floor(now.getTime() / HOUR) * HOUR;
  const asked = useMemo(
    () => askedOf({ view: 'requests', time, service, doing, state, took: band }, hour),
    [time, service, doing, state, band, hour],
  );
  const narrow = useCallback<Narrow>(
    (change) => {
      window.location.hash = routeHash({ view: 'requests', time, service, doing, state, took: band, ...change });
    },
    [time, service, doing, state, band],
  );
  const counting = useRequestCounts(asked.selector, asked.live);
  const listing = useRequests(asked.selector, asked.live);
  const counts = counting.data?.counts;
  if (counts === undefined) {
    if (counting.isError)
      return (
        <div className="load-error">
          <Notice tone="danger" alert>
            读不到请求记录：{toApiError(counting.error).message}
          </Notice>
          <Button onClick={() => void counting.refetch()}>重试</Button>
        </div>
      );
    return <p role="status">正在读请求记录…</p>;
  }
  const { span } = asked;
  const newest = asked.live ? listing.data?.pages[0]?.requests[0]?.start_time : undefined;
  const total = totalOf(counts, span);
  const shown = { reg: registry, route, counts, narrow };
  return (
    <div className="view view-charts">
      <h1 className="visually-hidden">请求追踪</h1>
      <Facts
        items={[
          ...facts(registry, route, counts, total),
          ...(newest === undefined ? [] : [{ name: '最新一次', value: formatRelative(newest, now) }]),
        ]}
      />
      <div className="requests">
        <HistoryPanel {...shown} span={span} now={hour} note={`${total.requests.toLocaleString('en-US')} 次`} />
        <div className="requests-side">
          <ServicesPanel key={service} {...shown} />
          <DurationsPanel {...shown} />
        </div>
        <ListPanel {...shown} query={listing} span={span} now={hour} open={setOpened} />
      </div>
      {opened === null ? null : <RequestDetail reg={registry} opened={opened} onClose={() => setOpened(null)} />}
    </div>
  );
}
