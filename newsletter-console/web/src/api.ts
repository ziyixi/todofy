import { queryOptions, infiniteQueryOptions } from '@tanstack/react-query';
import { ArchiveStatusSchema } from '@ziyixi/proto/newsletter/ui/v1/archive_status_pb';
import { EditionRenderingSchema, EditionSchema } from '@ziyixi/proto/newsletter/ui/v1/edition_pb';
import {
  ListEditionsResponseSchema,
  ListModelCallsResponseSchema,
  ListRunsResponseSchema,
  NewsletterUiService,
  SummarizeModelUsageResponseSchema,
  SummarizeRecentDaysResponseSchema,
} from '@ziyixi/proto/newsletter/ui/v1/newsletter_ui_service_pb';
import { OverviewSchema } from '@ziyixi/proto/newsletter/ui/v1/overview_pb';
import { RunSchema } from '@ziyixi/proto/newsletter/ui/v1/run_pb';
import { SourceCatalogSchema } from '@ziyixi/proto/newsletter/ui/v1/source_catalog_pb';
import type { ArchiveStatus } from '@ziyixi/proto/newsletter/ui/v1/archive_status_wire';
import type { Edition, EditionRendering } from '@ziyixi/proto/newsletter/ui/v1/edition_wire';
import type {
  ListEditionsResponse,
  ListModelCallsResponse,
  ListRunsResponse,
  SummarizeModelUsageResponse,
  SummarizeRecentDaysResponse,
} from '@ziyixi/proto/newsletter/ui/v1/newsletter_ui_service_wire';
import type { Overview } from '@ziyixi/proto/newsletter/ui/v1/overview_wire';
import type { Run } from '@ziyixi/proto/newsletter/ui/v1/run_wire';
import type { SourceCatalog } from '@ziyixi/proto/newsletter/ui/v1/source_catalog_wire';
import { keeping } from '@ziyixi/offline-shell/quick';
import { createHttpClient, type HttpCall } from '@ziyixi/proto/http-client';
import { toWire } from '@ziyixi/proto/wire-json';

const send = (call: HttpCall): Promise<Response> =>
  fetch(call.url, { method: call.httpMethod, body: call.body, credentials: 'same-origin', redirect: 'error' });

/** The pages open with the lists and sums they showed last. An issue also tells of the owner's mail and is always asked. */
const KEPT = [
  /\/(?:overview|archiveStatus|sourceCatalog|editions|runs|runs:summarizeModelUsage|runs:summarizeRecentDays)$/,
];
export const client = createHttpClient(NewsletterUiService, keeping(send, { only: KEPT }));

/**
 * The reads the pages make, as wire JSON (snake_case fields, enum names): the client reads each answer leniently into
 * its message, and the pages read the wire shape, as Fleet's do.
 */
export const read = {
  overview: async (): Promise<Overview> => toWire(OverviewSchema, await client.getOverview({ name: 'overview' })),
  runs: async (): Promise<ListRunsResponse> => toWire(ListRunsResponseSchema, await client.listRuns({})),
  run: async (name: string): Promise<Run> => toWire(RunSchema, await client.getRun({ name })),
  /** The run of each day of the overview's 14, with what the charts over days need. */
  recentDays: async (): Promise<SummarizeRecentDaysResponse> =>
    toWire(SummarizeRecentDaysResponseSchema, await client.summarizeRecentDays({})),
  modelCalls: async (parent: string): Promise<ListModelCallsResponse> =>
    toWire(ListModelCallsResponseSchema, await client.listModelCalls({ parent, pageSize: 200 })),
  /** The use of every day, and of the range in total and by step; an empty end of it is the first or the last run's. */
  modelUsage: async (firstIssueDate: string, lastIssueDate: string): Promise<SummarizeModelUsageResponse> =>
    toWire(SummarizeModelUsageResponseSchema, await client.summarizeModelUsage({ firstIssueDate, lastIssueDate })),
  editions: async (monthValue: string): Promise<ListEditionsResponse> =>
    toWire(ListEditionsResponseSchema, await client.listEditions({ month: monthValue })),
  edition: async (name: string): Promise<Edition> => toWire(EditionSchema, await client.getEdition({ name })),
  /** The frozen email, read only when the owner opens 邮件原样 or 纯文本. */
  rendering: async (edition: string): Promise<EditionRendering> =>
    toWire(EditionRenderingSchema, await client.getEditionRendering({ name: `${edition}/rendering` })),
  sourceCatalog: async (): Promise<SourceCatalog> =>
    toWire(SourceCatalogSchema, await client.getSourceCatalog({ name: 'sourceCatalog' })),
  archiveStatus: async (): Promise<ArchiveStatus> =>
    toWire(ArchiveStatusSchema, await client.getArchiveStatus({ name: 'archiveStatus' })),
};

/** While a run is queued or running, every page that shows it reads it again this often, until it ends. */
export const RUNNING_REFETCH_MS = 30_000;

/** How often an open page reads what it shows again, with no run in progress. */
export const REFETCH_MS = 120_000;

export const inProgress = (run: Run | undefined): boolean => run?.state === 'running' || run?.state === 'queued';

/** The runs behind the first screen's charts and their windows. */
export const recentDaysQuery = queryOptions({
  queryKey: ['recentDays'],
  queryFn: read.recentDays,
  refetchInterval: (query) => (inProgress(query.state.data?.runs?.[0]) ? RUNNING_REFETCH_MS : REFETCH_MS),
  refetchOnWindowFocus: true,
});

/** The sources and their recent outcomes, on 来源 and in the first screen's windows about them. */
export const sourceCatalogQuery = queryOptions({
  queryKey: ['sourceCatalog'],
  queryFn: () => read.sourceCatalog(),
  refetchInterval: REFETCH_MS,
});

/** The issues a month at a time, from `start` (empty: the newest) back; each answer names the month before it. */
export const editionsQuery = (start: string) =>
  infiniteQueryOptions({
    queryKey: ['editions', start],
    refetchInterval: REFETCH_MS,
    queryFn: ({ pageParam }) => read.editions(pageParam),
    initialPageParam: start,
    getNextPageParam: (last) => last.earlier_month || undefined,
  });

/** One issue with its whole text, in the reader and in the feed's window. */
export const editionQuery = (name: string) =>
  queryOptions({ queryKey: ['edition', name], queryFn: () => read.edition(name) });

/** One run's read, on its own page. */
export const runQuery = (name: string) =>
  queryOptions({
    queryKey: ['run', name],
    queryFn: () => read.run(name),
    refetchInterval: (query) => (inProgress(query.state.data) ? RUNNING_REFETCH_MS : false),
  });

/**
 * A run's model calls: read again while it runs, and once more under a key of their own when it has ended, so the
 * table never stops at what an earlier read found.
 */
export const callsQuery = (run: Run | undefined) =>
  queryOptions({
    queryKey: ['modelCalls', run?.name, inProgress(run)],
    queryFn: () => read.modelCalls(run?.name ?? ''),
    enabled: run !== undefined,
    refetchInterval: inProgress(run) ? RUNNING_REFETCH_MS : false,
    placeholderData: (earlier, query) => (query?.queryKey[1] === run?.name ? earlier : undefined),
  });
