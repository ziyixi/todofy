/** The start of an owner page: React in index.html's #root, and the one QueryClient all its queries share. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';

/** Shows `app`. A read that fails is asked once more before the page says so. Answers the client, to read anew with. */
export function openPage(app: ReactNode): QueryClient {
  const root = document.getElementById('root');
  if (root === null) throw new Error('index.html has no #root');
  const client = new QueryClient({ defaultOptions: { queries: { retry: 1 } } });
  createRoot(root).render(
    <StrictMode>
      <QueryClientProvider client={client}>{app}</QueryClientProvider>
    </StrictMode>,
  );
  return client;
}
