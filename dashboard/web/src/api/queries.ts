import {
  keepPreviousData,
  QueryClient,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  type Query,
} from '@tanstack/react-query';
import { useMutation } from '@ziyixi/query-kit';
import { useEffect, useRef } from 'react';
import type {
  AttentionItem,
  CloudflareView,
  FlowsView,
  GuardLevel,
  HomeView,
  OpsView,
  QuotaPlan,
  QuotaResource,
  ShellFields,
  ViewId,
} from '../../../worker/src/api-types.ts';
import type { PasskeyPurpose } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import type { RequestSelector } from '@ziyixi/proto/traces/query/v2/traces_query_service_wire';
import { ApiError, api, type ItemsShown } from './client';
import { applyAttentionResult } from './attention-cache';
import { proveWithPasskey } from './passkey-proof';

/**
 * Only the visible view is read, every 5 minutes while the page is visible (the cron updates the data
 * every 30); a view's query is disabled while another tab is shown, so hidden views never poll.
 */
export const VIEW_INTERVAL_MS = 5 * 60_000;
export const REGISTRY_KEY = ['v2', 'registry'] as const;
export const viewKey = (view: ViewId) => ['v2', view] as const;

export interface ViewData {
  home: HomeView;
  flows: FlowsView;
  cloudflare: CloudflareView;
  ops: OpsView;
}

const FETCH: { readonly [V in ViewId]: () => Promise<ViewData[V]> } = {
  home: () => api.home(),
  flows: () => api.flows(),
  cloudflare: () => api.cloudflare(),
  ops: () => api.ops(),
};

/** Retry only failures that can heal by themselves; a 4xx will not change on a second try. */
function shouldRetry(failures: number, error: unknown): boolean {
  if (failures >= 2) return false;
  return !(error instanceof ApiError) || error.status === 0 || error.status >= 500;
}

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: shouldRetry, staleTime: 60_000 },
      mutations: { retry: false },
    },
  });
}

/** The registry is static per build: fetched once per page load. */
export function useRegistry() {
  return useQuery({ queryKey: REGISTRY_KEY, queryFn: () => api.registry(), staleTime: Infinity, gcTime: Infinity });
}

export function useView<V extends ViewId>(view: V, enabled: boolean) {
  return useQuery({
    queryKey: viewKey(view),
    queryFn: FETCH[view],
    enabled,
    refetchInterval: VIEW_INTERVAL_MS,
    refetchIntervalInBackground: false,
  });
}

/** Every dynamic view but `except` (the registry never changes within a build). */
function otherViews(except: ViewId | null) {
  return (query: Query) =>
    query.queryKey[0] === 'v2' && query.queryKey[1] !== 'registry' && query.queryKey[1] !== except;
}

/**
 * Owner refresh of the app statuses and probes (RefreshHomeView; the Worker polls each app at most every
 * 10 minutes and answers at most once a minute with fresh data). Afterwards the visible view is
 * read again, so 流程 and the apps' pages show the new statuses too.
 */
export function useRefreshHome() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api.refreshHome(),
    onSuccess: (home) => {
      client.setQueryData(viewKey('home'), home);
      void client.invalidateQueries({ predicate: otherViews('home') });
    },
  });
}

/** Refresh usage and advance the bounded configuration check, at most once a minute. */
export function useRefreshCloudflare() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api.refreshCloudflare(),
    onSuccess: (cloudflare) => {
      client.setQueryData(viewKey('cloudflare'), cloudflare);
      void client.invalidateQueries({ predicate: otherViews('cloudflare') });
    },
  });
}

/** A proof of the owner's passkey for exactly `purpose`, or its failure thrown as an ApiError the page shows. */
async function proofFor(purpose: PasskeyPurpose): Promise<string> {
  const proved = await proveWithPasskey(purpose);
  if (!proved.ok) throw new ApiError(0, 'passkey_failed', proved.message);
  return proved.proof;
}

/** The active quota plan: either one changes what the guard sheds, so the owner's passkey confirms it first. */
export function useSwitchQuotaPlan() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (plan: QuotaPlan) =>
      api.switchQuotaPlan(plan, await proofFor({ kind: 'quota_plan', value: plan })),
    onSuccess: (cloudflare) => {
      client.setQueryData(viewKey('cloudflare'), cloudflare);
      void client.invalidateQueries({ predicate: otherViews('cloudflare') });
    },
  });
}

export function useRestoreStorageBatch() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (batch: string) =>
      api.restoreStorageBatch(batch, await proofFor({ kind: 'restore_trash', batch })),
    onSuccess: () => client.invalidateQueries({ queryKey: appRecordKey('storage') }),
  });
}

export function useStartCanary() {
  const client = useQueryClient();
  return useMutation({
    // One request_id per owner action (made in the client): the CSRF retry repeats the same request.
    mutationFn: (canaryId: string) => api.startCanary(canaryId),
    onSettled: () => client.invalidateQueries({ predicate: otherViews(null) }),
  });
}

export function useRequestWebsiteSync() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (requestId: string) => api.requestWebsiteSync(requestId),
    onSettled: () => client.invalidateQueries({ predicate: otherViews(null) }),
  });
}

export function useSetGuard() {
  const client = useQueryClient();
  return useMutation({
    // Clearing a shed relaxes the guard: the owner's passkey confirms it first; forcing one is a click.
    mutationFn: async ({ level, app }: { level: GuardLevel; app: string }) =>
      api.setGuard(level, app, level === 'normal' ? await proofFor({ kind: 'guard_clear', app }) : undefined),
    onSuccess: ({ guard }) => {
      client.setQueryData<OpsView>(viewKey('ops'), (old) => (old ? { ...old, guard } : old));
      client.setQueryData<CloudflareView>(viewKey('cloudflare'), (old) => (old ? { ...old, guard } : old));
    },
    onSettled: () => client.invalidateQueries({ predicate: otherViews(null) }),
  });
}

/** One owner action keeps its UUID across transport retries; every view reads the durable result. */
export function useAttentionAction(onSaved: (item: AttentionItem) => void) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (action: { name: string; etag: string; requestId: string; restore: boolean }) =>
      action.restore
        ? api.restoreAttention(action.name, action.etag, action.requestId)
        : api.dismissAttention(action.name, action.etag, action.requestId),
    onSuccess: (item, action) => {
      onSaved(item);
      client.setQueriesData<ShellFields>({ predicate: otherViews(null) }, (old) =>
        old ? applyAttentionResult(old, action.etag, item) : old,
      );
    },
    onSettled: () => client.invalidateQueries({ predicate: otherViews(null) }),
  });
}

// ---- the incident inbox's pages and the owner's passkeys -------------------------------------------------

export const INBOX_KEY = ['v2', 'opsInbox'] as const;
export const itemsKey = ({ state, domain }: ItemsShown) =>
  ['v2', 'opsItems', state ?? 'open', domain ?? 'all'] as const;
export const itemKey = (id: string) => ['v2', 'opsItem', id] as const;
export const PASSKEYS_KEY = ['v2', 'passkeyStatus'] as const;

/**
 * The inbox: one shared read on every tab, for the 事项 badge (a page loaded on 用量 has it too). It polls every 5
 * minutes, like the views, only while 事项 (`shown`) is on screen; elsewhere it is read once and kept, and coming
 * back to 事项 reads it again when it is stale (as a view's tab does).
 */
export function useOpsInbox(shown: boolean) {
  const query = useQuery({
    queryKey: INBOX_KEY,
    queryFn: () => api.opsInbox(),
    refetchInterval: shown ? VIEW_INTERVAL_MS : false,
    refetchIntervalInBackground: false,
  });
  const wasShown = useRef(shown);
  const { isStale, refetch } = query;
  useEffect(() => {
    if (shown && !wasShown.current && isStale) void refetch();
    wasShown.current = shown;
  }, [shown, isStale, refetch]);
  return query;
}

/** The 事项 tab's list: the open items or those in a state, of every group or one, a page of 50 at a time. */
export function useOpsItems(shown: ItemsShown, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: itemsKey(shown),
    queryFn: ({ pageParam }) => api.opsItems(shown, pageParam),
    initialPageParam: '',
    getNextPageParam: (last) => (last.next_page_token === '' ? undefined : last.next_page_token),
    enabled,
    refetchInterval: VIEW_INTERVAL_MS,
    refetchIntervalInBackground: false,
  });
}

export function useOpsItem(id: string | null) {
  return useQuery({ queryKey: itemKey(id ?? ''), queryFn: () => api.opsItem(id ?? ''), enabled: id !== null });
}

export function usePasskeyStatus(enabled: boolean) {
  return useQuery({ queryKey: PASSKEYS_KEY, queryFn: () => api.passkeyStatus(), enabled });
}

/**
 * A write of the inbox's pages or the passkeys: once it settles, every view is read again (the inbox, the lists, the
 * item and Home's own views all show what it changed).
 */
export function useOpsWrite<I, O>(write: (input: I) => Promise<O>) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: write,
    onSettled: () => client.invalidateQueries({ predicate: otherViews(null) }),
  });
}

// ---- an app's page and the backups --------------------------------------------------------------------------

export const appRecordKey = (entry: string) => ['v2', 'appRecord', entry] as const;
export const BACKUP_STATUS_KEY = ['v2', 'backupStatus'] as const;
export const BACKUP_OVERVIEW_KEY = ['v2', 'backupOverview'] as const;

/** An app's page beyond its status (GetAppRecord): read while the page is shown, every 5 minutes like the views. */
export function useAppRecord(entry: string | null) {
  return useQuery({
    queryKey: appRecordKey(entry ?? ''),
    queryFn: () => api.appRecord(entry ?? ''),
    enabled: entry !== null,
    refetchInterval: VIEW_INTERVAL_MS,
    refetchIntervalInBackground: false,
  });
}

/** Home's own backup (GetBackupStatus), on 备份 and on Home's own page. */
export function useBackupStatus(enabled: boolean) {
  return useQuery({
    queryKey: BACKUP_STATUS_KEY,
    queryFn: () => api.backupStatus(),
    enabled,
    refetchInterval: VIEW_INTERVAL_MS,
    refetchIntervalInBackground: false,
  });
}

/** Every backup's second copy and newest verification (GetBackupOverview), on 备份 and on an app's page. */
export function useBackupOverview(enabled: boolean) {
  return useQuery({
    queryKey: BACKUP_OVERVIEW_KEY,
    queryFn: () => api.backupOverview(),
    enabled,
    refetchInterval: VIEW_INTERVAL_MS,
    refetchIntervalInBackground: false,
  });
}

/** Every scheduled job of the applications (GetJobOverview), read while 后台任务 is shown. */
export function useJobOverview() {
  return useQuery({
    queryKey: ['v2', 'jobOverview'],
    queryFn: () => api.jobOverview(),
    refetchInterval: VIEW_INTERVAL_MS,
    refetchIntervalInBackground: false,
  });
}

// ---- the releases ------------------------------------------------------------------------------------------

export const RELEASES_KEY = ['v2', 'releasesView'] as const;

/** 发布's view (GetReleasesView): read while the tab is shown, every 5 minutes like the views. */
export function useReleasesView(enabled: boolean) {
  return useQuery({
    queryKey: RELEASES_KEY,
    queryFn: () => api.releasesView(),
    enabled,
    refetchInterval: VIEW_INTERVAL_MS,
    refetchIntervalInBackground: false,
  });
}

/** The releases of the last two weeks (GetReleaseHistory), for 总览 and 发布. */
export function useReleaseHistory() {
  return useQuery({
    queryKey: ['v2', 'releaseHistory'],
    queryFn: () => api.releaseHistory(),
    refetchInterval: VIEW_INTERVAL_MS,
    refetchIntervalInBackground: false,
  });
}

// ---- the overview -------------------------------------------------------------------------------------------

/** 总览's two weeks and the system map's amounts (GetSystemOverview). */
export function useSystemOverview() {
  return useQuery({
    queryKey: ['v2', 'systemOverview'],
    queryFn: () => api.systemOverview(),
    refetchInterval: VIEW_INTERVAL_MS,
    refetchIntervalInBackground: false,
  });
}

// ---- the assistant's records -------------------------------------------------------------------------------

/** Only the open task detail reads this. Release the body when that view closes. */
export function useTaskText(task: string) {
  return useQuery({
    queryKey: ['v2', 'taskText', task],
    queryFn: () => api.taskText(task),
    gcTime: 0,
    staleTime: 0,
  });
}

/** The assistant's schedule registry (GetSchedulesView): read while 总览, 定时任务 or 约定 is shown, every 5 minutes. */
export function useSchedules() {
  return useQuery({
    queryKey: ['v2', 'schedulesView'],
    queryFn: () => api.schedulesView(),
    refetchInterval: VIEW_INTERVAL_MS,
    refetchIntervalInBackground: false,
  });
}

// ---- the usage history -------------------------------------------------------------------------------------

export const usageHistoryKey = (quota: QuotaResource, days: number) => ['v2', 'usageHistory', quota, days] as const;

/** 用量's history of one line (GetUsageHistory): read while the tab is shown, every 5 minutes like the views. */
export function useUsageHistory(quota: QuotaResource, days: number, enabled: boolean) {
  return useQuery({
    queryKey: usageHistoryKey(quota, days),
    queryFn: () => api.usageHistory(quota, days),
    enabled,
    refetchInterval: VIEW_INTERVAL_MS,
    refetchIntervalInBackground: false,
  });
}

// ---- the requests ------------------------------------------------------------------------------------------

const REQUESTS_PAGE = 25;

/**
 * How many requests there are under some conditions (GetRequestCounts). A time that is still running is read again every
 * 5 minutes; the page keeps the last answer while the next one is read.
 */
export function useRequestCounts(selector: RequestSelector, live: boolean) {
  return useQuery({
    queryKey: ['v2', 'requestCounts', selector],
    queryFn: () => api.requestCounts(selector),
    refetchInterval: live ? VIEW_INTERVAL_MS : false,
    refetchIntervalInBackground: false,
    placeholderData: keepPreviousData,
  });
}

/** The requests themselves, page after page (ListRequests). The first page alone is read again while time goes on. */
export function useRequests(selector: RequestSelector, live: boolean) {
  return useInfiniteQuery({
    queryKey: ['v2', 'requests', selector],
    queryFn: ({ pageParam }) => api.requests(selector, REQUESTS_PAGE, pageParam),
    initialPageParam: '',
    getNextPageParam: (last) => (last.next_page_token === '' ? undefined : last.next_page_token),
    refetchInterval: ({ state }) => (live && (state.data?.pages.length ?? 0) <= 1 ? VIEW_INTERVAL_MS : false),
    refetchIntervalInBackground: false,
    placeholderData: keepPreviousData,
  });
}

/** One piece of work (GetRequestWork). */
export function useRequestWork(trace: string, start: string) {
  return useQuery({
    queryKey: ['v2', 'requestWork', trace],
    queryFn: () => api.requestWork(trace, start),
  });
}
