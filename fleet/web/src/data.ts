/** The owner API's reads, each bounded and shared by the views that need the same one. */
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { toWire } from '@ziyixi/proto/wire-json';
import {
  ListJobRunsResponseSchema,
  SummarizeNodeMetricsRequest_Range as Range,
  SummarizeNodeMetricsResponseSchema,
} from '@ziyixi/proto/fleet/ui/v1/fleet_ui_service_pb';
import { client } from './api.ts';
import { toRuns } from './lanes.ts';
import { toGrid, type Grid } from './metrics.ts';
import { MINUTE, type Run } from './server.ts';

export type RangeName = 'day' | 'week' | 'month' | 'half_year' | 'two_years';
export const RANGE_LABELS: Readonly<Record<RangeName, string>> = {
  day: '24 小时',
  week: '7 天',
  month: '30 天',
  half_year: '180 天',
  two_years: '2 年',
};
const RANGES: Readonly<Record<RangeName, Range>> = {
  day: Range.DAY,
  week: Range.WEEK,
  month: Range.MONTH,
  half_year: Range.HALF_YEAR,
  two_years: Range.TWO_YEARS,
};

/** Reports come every five minutes, so nothing is read again sooner. */
const FRESH = { staleTime: 4 * MINUTE, refetchInterval: 5 * MINUTE, placeholderData: keepPreviousData } as const;
/** Five-minute steps, so a view that renders often asks for the same window. */
const settled = (at: number): number => Math.floor(at / (5 * MINUTE)) * 5 * MINUTE;

export interface Read<T> {
  readonly data: T | null;
  readonly failed: boolean;
  readonly loading: boolean;
}

/** A node's metrics over a range, every series or the named ones, on one grid. */
export function useGrid(node: string | undefined, range: RangeName, metrics: readonly string[] = []): Read<Grid> {
  const query = useQuery({
    ...FRESH,
    queryKey: ['nodeMetrics', node, range, ...metrics],
    queryFn: async () =>
      toWire(
        SummarizeNodeMetricsResponseSchema,
        await client.summarizeNodeMetrics({ name: node ?? '', range: RANGES[range], metrics: [...metrics] }),
      ),
    enabled: node !== undefined,
  });
  const { data } = query;
  const grid = useMemo(() => (data ? toGrid(data) : null), [data]);
  return { data: grid, failed: query.isError, loading: query.isFetching };
}

/** The runs of one job, or of every job (`-`), scheduled at or after `since`; at most `size` of each. */
export function useRuns(job: string, { since, size }: { since?: number; size?: number }): Read<Run[]> {
  const start = since === undefined ? undefined : settled(since);
  const query = useQuery({
    ...FRESH,
    queryKey: ['jobRuns', job, start, size],
    queryFn: async () =>
      toWire(
        ListJobRunsResponseSchema,
        await client.listJobRuns({
          parent: `jobs/${job}`,
          ...(start === undefined ? {} : { startTime: timestampFromMs(start) }),
          ...(size === undefined ? {} : { pageSize: size }),
        }),
      ),
  });
  const { data } = query;
  const runs = useMemo(() => (data ? toRuns(data.job_runs) : null), [data]);
  return { data: runs, failed: query.isError, loading: query.isFetching };
}
