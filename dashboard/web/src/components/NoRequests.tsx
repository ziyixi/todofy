import { useView } from '../api/queries';
import { unreadUsage } from '../lib/usage';
import { Empty, useNow } from './ui';

/**
 * In place of a chart of today's requests that has nothing to draw: nobody asked for anything, or the usage was not read
 * today (GetCloudflareView, read here only when there is nothing: on 流程 the page itself does not have it).
 */
export function NoRequests() {
  const usage = useView('cloudflare', true).data?.usage;
  const now = useNow();
  return <Empty>{unreadUsage(usage, now) ?? '今天还没有请求'}。</Empty>;
}
