/** The requests of 请求追踪 one line each, a page of them at a time: a line is one piece of work and opens it. */
import { clock, dayWords, type RecordGroup, type RecordRow } from '@ziyixi/ui-charts';
import { Panel, Records } from '@ziyixi/ui-charts/react';
import { Button, Segmented } from '@ziyixi/ui-kit';
import { useEffect, useMemo } from 'react';
import { toApiError } from '../api/client';
import type { useRequests } from '../api/queries';
import type { Reg } from '../lib/registry';
import {
  conditionWords,
  isArchived,
  lengthShare,
  requestName,
  serviceName,
  tallyByDay,
  took,
  works,
  type Asked,
  type Work,
} from '../lib/requests';
import type { Shown } from './RequestCharts';
import { Empty, Notice } from './ui';

/** The piece of work a click opens. */
export interface Opened {
  readonly trace: string;
  readonly start: string;
  readonly title: string;
}
type Open = (opened: Opened) => void;

const STATES = [
  { value: 'all', label: '全部' },
  { value: 'failed', label: '失败' },
] as const;

function rowOf(reg: Reg, page: number, { first, start, ms, did, failed, stumbled }: Work, open: Open): RecordRow {
  const name = serviceName(reg, first.service);
  const title = `${name}：${requestName(first)}，${dayWords(start)} ${clock(start)}`;
  return {
    id: `${page} ${first.trace_id} ${first.start_time} ${first.name}`,
    time: clock(start),
    state: failed ? 'danger' : stumbled ? 'warn' : 'ok',
    name,
    text: did.join('、'),
    size: lengthShare(ms),
    figures: [took(ms)],
    pick: () => open({ trace: first.trace_id, start: first.start_time, title }),
  };
}

/** The loaded pages by day, each day with what it holds in all. */
function groupsOf(
  { reg, counts }: Pick<Shown, 'reg' | 'counts'>,
  pages: readonly { readonly requests: Parameters<typeof works>[0] }[],
  span: Asked['span'],
  open: Open,
): RecordGroup[] {
  const days = new Map([...tallyByDay(counts, span)].map(([day, tally]) => [dayWords(day), tally]));
  const groups = new Map<string, RecordRow[]>();
  for (const [page, { requests }] of pages.entries())
    for (const work of works(requests)) {
      const day = dayWords(work.start);
      groups.set(day, [...(groups.get(day) ?? []), rowOf(reg, page, work, open)]);
    }
  return [...groups].map(([title, rows]) => {
    const { requests, failed } = days.get(title) ?? { requests: 0, failed: 0 };
    const all = `${requests.toLocaleString('en-US')} 次`;
    const note = failed === 0 ? all : failed === requests ? `失败 ${all}` : `${all}，失败 ${failed}`;
    return { title, rows, ...(requests === 0 ? {} : { note }) };
  });
}

interface Props extends Shown {
  readonly query: ReturnType<typeof useRequests>;
  readonly span: Asked['span'];
  readonly now: number;
  readonly open: Open;
}

/** What stands under the lines: the next page, or that it is on its way. */
function More({ query, last, now }: Pick<Props, 'query' | 'now'> & { last: number }) {
  if (query.isFetching)
    return (
      <p role="status" className="muted">
        {isArchived(last, now) ? '两周以前的要先从归档里取回来，要几秒…' : '正在读…'}
      </p>
    );
  return query.hasNextPage ? <Button onClick={() => void query.fetchNextPage()}>再往前看</Button> : null;
}

export function ListPanel({ query, span, now, open, ...shown }: Props) {
  const { reg, route, counts, narrow } = shown;
  const { data, hasNextPage, isFetching, isError, fetchNextPage } = query;
  const groups = useMemo(
    () => groupsOf({ reg, counts }, data?.pages ?? [], span, open),
    [reg, counts, data, span, open],
  );
  // A page may only say where to go on: at a day that is still in the archive. After a failure the reader asks again.
  const empty = data?.pages.at(-1)?.requests.length === 0;
  useEffect(() => {
    if (empty && hasNextPage && !isFetching && !isError) void fetchNextPage();
  }, [empty, hasNextPage, isFetching, isError, fetchNextPage]);
  const words = conditionWords(reg, route);
  const last = data?.pages.at(-1)?.requests.at(-1);
  return (
    <Panel
      title="每一次"
      note={words === '' ? '点开看它经过了哪些服务，时间花在哪' : `只看：${words}`}
      aside={
        <>
          {words === '' ? null : (
            <Button
              size="s"
              onClick={() => narrow({ service: undefined, doing: undefined, state: undefined, took: undefined })}
            >
              去掉条件
            </Button>
          )}
          <Segmented
            label="看哪些"
            options={STATES}
            value={route.state === undefined ? 'all' : 'failed'}
            onChange={(value) => narrow({ state: value === 'all' ? undefined : value })}
            size="s"
          />
        </>
      }
    >
      {isError ? (
        <Notice tone="danger" alert>
          读不到：{toApiError(query.error).message}
        </Notice>
      ) : null}
      {groups.length > 0 ? <Records label="请求" groups={groups} figures={['用时']} /> : null}
      {groups.length === 0 && !isFetching && !isError && !hasNextPage ? <Empty>没有这样的请求。</Empty> : null}
      <div className="requests-more">
        <More query={query} last={last === undefined ? (span?.[1] ?? now) : Date.parse(last.start_time)} now={now} />
      </div>
    </Panel>
  );
}
