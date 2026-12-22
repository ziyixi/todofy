import { QueryClient } from '@tanstack/react-query';

/** The page's reads. One without a network fails and says so; by default it would wait for the network without a word. */
export function pageClient(retry = 1): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry, networkMode: 'always' } } });
}
