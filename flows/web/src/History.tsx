import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Button, Card, Segmented, Select, Tag } from '@ziyixi/ui-kit';
import { go } from '@ziyixi/ui-shell/react';
import { Board } from '@ziyixi/ui-charts/react';
import type { Flow } from '@ziyixi/proto/flows/ui/v1/flow_pb';
import { api, all, summaryQuery } from './api.ts';
import { dayFromHash, filterFor, type Filter } from './model.ts';
import { ByDay } from './Stats.tsx';
import { Pending, RunRows } from './parts.tsx';

const STATES: { value: Filter; label: string }[] = [
  { value: 'ALL', label: '全部' },
  { value: 'RUNNING', label: '运行中' },
  { value: 'DONE', label: '已完成' },
  { value: 'QUIET', label: '没打扰你' },
  { value: 'FAILED', label: '没跑完' },
];

export function History({ flows, hash }: { flows: readonly Flow[]; hash: string }) {
  const day = dayFromHash(hash);
  const [parent, setParent] = useState(all);
  const [state, select] = useState<Filter>('ALL');
  const filter = filterFor(state, day);
  const days = useQuery(summaryQuery(parent));
  const runs = useInfiniteQuery({
    queryKey: ['runs', parent, filter],
    initialPageParam: '',
    queryFn: ({ pageParam }) => api.listRuns({ parent, pageToken: pageParam, pageSize: 20, filter }),
    getNextPageParam: (response) => response.nextPageToken || undefined,
  });
  return (
    <>
      <h1 className="pc-visually-hidden">运行</h1>
      {days.data ? (
        <Board>
          <ByDay days={days.data} count={30} onDay={(pick) => go('#runs?day=' + pick)} />
        </Board>
      ) : (
        <Pending error={days.error} />
      )}
      <Card stack>
        <header className="heading-line">
          <div className="select-status">
            <Segmented label="运行状态" options={STATES} size="s" value={state} onChange={select} />
          </div>
          <Select
            label="流程"
            size="s"
            value={parent}
            options={[{ value: all, label: '所有流程' }, ...flows.map((f) => ({ value: f.name, label: f.title }))]}
            onChange={setParent}
          />
          {day && (
            <Tag tone="accent" onRemove={() => go('#runs')}>
              {day}
            </Tag>
          )}
        </header>
        {runs.data && <RunRows runs={runs.data.pages.flatMap((page) => page.runs)} flows={flows} />}
        {runs.isPending || runs.isError ? <Pending error={runs.error} /> : null}
        {runs.hasNextPage && (
          <Button onClick={() => void runs.fetchNextPage()} disabled={runs.isFetchingNextPage}>
            再看 20 次
          </Button>
        )}
      </Card>
    </>
  );
}
