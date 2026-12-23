import { queryOptions } from '@tanstack/react-query';
import { askingAlways } from '@ziyixi/offline-shell/quick';
import { sameOriginSend, withApiErrors } from '@ziyixi/owner-client';
import { createHttpClient } from '@ziyixi/proto/http-client';
import { FlowsUiService } from '@ziyixi/proto/flows/ui/v1/flows_ui_service_pb';
import { Run_State } from '@ziyixi/proto/flows/ui/v1/run_pb';

export const api = withApiErrors(createHttpClient(FlowsUiService, askingAlways(sameOriginSend())), {
  messages: {
    NOT_STARTABLE: '这个流程只能自动触发。',
    FLOW_PAUSED: '这个流程已暂停。',
    DAILY_LIMIT: '今天的运行次数已达上限。',
    NOT_RETRYABLE: '这次运行已不能重试。',
    NOT_FOUND: '找不到这条记录。',
  },
});

export const all = 'flows/-';
export const flowsQuery = queryOptions({
  queryKey: ['flows'],
  queryFn: async () => (await api.listFlows({})).flows,
  refetchInterval: 60_000,
});
export const runsQuery = (parent: string, pageSize: number) =>
  queryOptions({
    queryKey: ['recent', parent, pageSize],
    queryFn: async () => (await api.listRuns({ parent, pageSize })).runs,
    refetchInterval: 60_000,
  });
export const summaryQuery = (parent: string) => {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return queryOptions({
    queryKey: ['days', parent, timeZone],
    queryFn: async () => (await api.summarizeRuns({ parent, timeZone })).days,
    refetchInterval: 60_000,
  });
};
export const runQuery = (name: string) =>
  queryOptions({
    queryKey: ['run', name],
    queryFn: () => api.getRun({ name }),
    enabled: Boolean(name),
    refetchInterval: (query) => (query.state.data?.state === Run_State.RUNNING ? 5000 : false),
  });

export const startersQuery = queryOptions({
  queryKey: ['starters'],
  queryFn: async () => (await api.listStarters({})).starters,
});
