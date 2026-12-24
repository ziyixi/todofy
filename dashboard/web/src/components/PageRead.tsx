/**
 * How a page's own read stands, in the same words on every page: on its way, not read, or an older answer because the
 * newest read failed. And how old that answer is, for the age beside 刷新.
 */
import { createContext, useContext, useEffect } from 'react';
import { toApiError } from '../api/client';
import { formatRelative } from '../lib/format';
import { Button, Notice } from './ui';

export function errorMessage(error: unknown): string {
  const { message, requestId } = toApiError(error);
  return requestId ? `${message}（请求 ${requestId}）` : message;
}

/** What is asked of a query here: any page's. */
interface Read {
  readonly data: unknown;
  readonly isError: boolean;
  readonly error: unknown;
  readonly refetch: () => Promise<unknown>;
}

/** In place of a number or a line whose answer is not there: nobody knows it, which is not none. Null once it was read. */
export const unreadWord = ({ data, isError }: Pick<Read, 'data' | 'isError'>): string | null =>
  data !== undefined ? null : isError ? '读不到' : '读取中';

export function ViewLoading() {
  return (
    <div className="view-loading" role="status">
      <span className="visually-hidden">正在加载</span>
      <div className="skeleton-block" aria-hidden="true" />
      <div className="skeleton-block" aria-hidden="true" />
    </div>
  );
}

/** In place of a page without an answer yet: that it is on its way, or why not (`failed`, then the reason) and 重试. */
export function PageUnread({ query, failed }: { query: Read; failed: string }) {
  if (!query.isError) return <ViewLoading />;
  return (
    <div className="load-error">
      <Notice tone="danger" alert>
        {failed}：{errorMessage(query.error)}
      </Notice>
      <Button onClick={() => void query.refetch()}>重试</Button>
    </div>
  );
}

/** Over a page whose newest read failed: what is shown is the answer of `at`. */
export function ReadAgain({ query, at, now }: { query: Read; at: string | number | undefined; now: Date }) {
  if (!query.isError || query.data === undefined || at === undefined) return null;
  return (
    <Notice tone="warn" alert>
      自动更新失败：{errorMessage(query.error)}。下面显示的是 {formatRelative(new Date(at).toISOString(), now)} 的数据。
    </Notice>
  );
}

/** Takes the age of the page's own data; undefined: the page shows Home's views, whose age the shell knows. */
export const PageAge = createContext<(at: string | null | undefined) => void>(() => undefined);

/** For a page that does not show Home's views: the header says how old its own answer is, and nothing before it is there. */
export function usePageAge(at: string | null): void {
  const tell = useContext(PageAge);
  useEffect(() => {
    tell(at);
    return () => tell(undefined);
  }, [tell, at]);
}
