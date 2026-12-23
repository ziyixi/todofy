/** The whole page over an owner API that answers from synthetic data, as the service would: by job, time and range. */
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi } from 'vitest';
import { fromWire } from '@ziyixi/proto/wire-json';
import {
  FleetStatusSchema,
  ListJobRunsResponseSchema,
  ListNodesResponseSchema,
  SummarizeNodeMetricsRequest_Range as Range,
  SummarizeNodeMetricsResponseSchema,
} from '@ziyixi/proto/fleet/ui/v1/fleet_ui_service_pb';
import fixture from '../../../../contracts/fleet-report-v1/fixtures/healthy.json';
import { client } from '../api.ts';
import { App } from '../App.tsx';
import { daySummary, INVENTORY, JOB_RUNS, NODE } from './nodes.ts';

export const NOW = Date.parse('2026-10-03T00:06:00Z');
export const REPORT = { ...fixture, workload_inventory: INVENTORY };
export const STATUS = {
  name: 'fleetStatus',
  generate_time: '2026-10-03T00:06:00Z',
  receive_time: '2026-10-03T00:05:02Z',
  freshness: 'fresh',
  changes: [],
  build_sha: '1'.repeat(40),
  report: REPORT,
};
/** The same report, when nothing came for four hours. */
export const OLD_STATUS = { ...STATUS, freshness: 'missing', receive_time: '2026-10-02T20:00:00Z' };

interface Run {
  readonly name: string;
  readonly schedule_time: string;
}
interface Answers {
  readonly status?: unknown;
  readonly nodes?: readonly unknown[];
  readonly runs?: readonly Run[];
}

/** One step is five minutes for a day, 35 for a week: both have the summary's 288. */
const WEEK_STEP = 2_100;

export function mock({ status = STATUS, nodes = [NODE], runs = JOB_RUNS }: Answers = {}) {
  const read = vi.spyOn(client, 'getFleetStatus').mockResolvedValue(fromWire(FleetStatusSchema, status).message);
  vi.spyOn(client, 'listNodes').mockResolvedValue(fromWire(ListNodesResponseSchema, { nodes }).message);
  const summarize = vi.spyOn(client, 'summarizeNodeMetrics').mockImplementation(({ range }) => {
    const summary = range === Range.WEEK ? daySummary(undefined, [], WEEK_STEP) : daySummary();
    return Promise.resolve(fromWire(SummarizeNodeMetricsResponseSchema, summary).message);
  });
  // As the service: the runs of one job (the newest `pageSize` of them) or of every job, from a time on.
  const list = vi.spyOn(client, 'listJobRuns').mockImplementation(({ parent = '', startTime, pageSize = 0 }) => {
    const since = Number(startTime?.seconds ?? 0) * 1000;
    const own = runs.filter(
      (run) => (parent === 'jobs/-' || run.name.startsWith(`${parent}/`)) && Date.parse(run.schedule_time) >= since,
    );
    const page = pageSize > 0 ? own.slice(0, pageSize) : own;
    return Promise.resolve(fromWire(ListJobRunsResponseSchema, { job_runs: page }).message);
  });
  return { read, summarize, list };
}

/** Starts the clock the tests of the page run by; `leave` puts everything back. */
export function enter(): void {
  vi.useFakeTimers({ now: NOW, shouldAdvanceTime: true });
}
export function leave(): void {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  window.location.hash = '';
}

export function show(hash = ''): ReturnType<typeof userEvent.setup> {
  window.location.hash = hash;
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={query}>
      <App />
    </QueryClientProvider>,
  );
  return userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
}

export const figure = (name: string): HTMLElement => screen.getByRole('region', { name });
