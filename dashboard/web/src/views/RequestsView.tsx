/**
 * 请求 `#/requests` (docs/design.md "Requests"): what every service ran, how long it took and what failed, the last 24
 * hours or any day of the last year, and one piece of work from its first step to its last. It is what the trace store
 * keeps: names, times and states, never what a request was about.
 */
import { monthDay, type Fact, type Step } from '@ziyixi/ui-charts';
import { Board, Facts, Steps } from '@ziyixi/ui-charts/react';
import { useState } from 'react';
import type { RequestsView as RequestsData } from '@ziyixi/proto/dashboard/ui/v1/requests_view_wire';
import { toApiError } from '../api/client';
import { useRequests } from '../api/queries';
import {
  DayField,
  DaysPanel,
  DurationsPanel,
  ListPanel,
  ServicesPanel,
  type Opened,
} from '../components/RequestCharts';
import { RequestDetail } from '../components/RequestDetails';
import { Notice } from '../components/ui';
import { formatRelative } from '../lib/format';
import type { Reg } from '../lib/registry';
import { requestName, serviceName, stretchOf, took, totals } from '../lib/requests';

const DAY_MS = 86_400_000;
/** A day is archived a few minutes after it ends; one that waits longer than this is late. */
const ARCHIVE_LATE_MS = 2 * DAY_MS;

function facts(reg: Reg, view: RequestsData, day: string): Fact[] {
  const { requests, steps, failed } = totals(view);
  const [slowest] = view.slowest.requests;
  return [
    { name: '看的是', value: day === '' ? '最近 24 小时' : day },
    { name: '请求', value: `${requests.toLocaleString('en-US')} 次` },
    { name: '有名字的步骤', value: `${steps.toLocaleString('en-US')} 次` },
    { name: '失败', value: `${failed} 次` },
    { name: '服务', value: `${view.summary.services.length} 个` },
    ...(slowest === undefined
      ? []
      : [
          {
            name: '最慢',
            value: `${serviceName(reg, slowest.service)}：${requestName(slowest)}，${took(slowest.duration_ms)}`,
          },
        ]),
  ];
}

/** How a request gets here, with how each part stands. */
function pipeline(view: RequestsData, now: Date): Step[] {
  const newest = Math.max(
    0,
    ...view.steps.requests.concat(view.slowest.requests).map((each) => Date.parse(each.start_time)),
  );
  const { days } = view.days;
  const archived = days.filter((each) => each.archived);
  const last = archived[0]?.day;
  const late = last !== undefined && now.getTime() - Date.parse(`${last}T00:00:00Z`) > ARCHIVE_LATE_MS + DAY_MS;
  return [
    {
      name: '各个服务发来',
      text: newest === 0 ? '这段时间没有' : `最新一条 ${formatRelative(new Date(newest).toISOString(), now)}`,
      state: newest === 0 ? 'idle' : 'ok',
    },
    {
      name: '最近 14 天随时查',
      text: `现在有 ${Math.min(days.length, 15)} 天`,
      state: days.length === 0 ? 'idle' : 'ok',
    },
    {
      name: '每天归档',
      text: last === undefined ? '还没到第一次' : `归档到 ${monthDay(Date.parse(`${last}T12:00:00`))}`,
      state: last === undefined ? 'idle' : late ? 'warn' : 'ok',
    },
    { name: '备份和第二份', text: '每天一份，看备份页', href: '#/backups' },
  ];
}

export function RequestsView({ registry, now }: { registry: Reg; now: Date }) {
  const [day, setDay] = useState('');
  const [opened, open] = useState<Opened | null>(null);
  // The last 24 hours move on with the hour; the charts repaint when their answer changes, not with the clock.
  const query = useRequests(stretchOf(day, now.getTime()), day === '');
  const view = query.data;
  if (view === undefined) {
    if (query.isError)
      return (
        <Notice tone="danger" alert>
          读不到请求记录：{toApiError(query.error).message}
        </Notice>
      );
    return (
      <p role="status">{day === '' ? '正在读请求记录…' : '正在读这一天。两周以前的要先从归档里取回来，要几秒…'}</p>
    );
  }
  const { days } = view.days;
  const choose = (next: string) => {
    open(null);
    setDay(next);
  };
  const shown = { reg: registry, view, open };
  return (
    <div className="view view-charts">
      <h1 className="visually-hidden">请求追踪</h1>
      <Facts items={facts(registry, view, day)} />
      <Steps label="一次请求怎么记下来" items={pipeline(view, now)} />
      <Board>
        <ServicesPanel {...shown} aside={<DayField day={day} choose={choose} days={days} />} />
        <ListPanel {...shown} />
      </Board>
      <Board>
        <DaysPanel days={days} day={day} choose={choose} />
        <DurationsPanel {...shown} />
      </Board>
      {opened === null ? null : (
        <RequestDetail reg={registry} view={view} opened={opened} open={open} onClose={() => open(null)} />
      )}
    </div>
  );
}
