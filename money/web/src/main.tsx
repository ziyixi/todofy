import '@ziyixi/ui-tokens/tokens.css';
import '@ziyixi/ui-shell/shell.css';
import '@ziyixi/ui-kit/kit.css';
import '@ziyixi/ui-charts/charts.css';
import './style.css';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { startQuick } from '@ziyixi/offline-shell/quick';
import { KitProvider } from '@ziyixi/ui-kit';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';

const root = document.getElementById('root');
if (root === null) throw new Error('index.html has no #root');
const client = new QueryClient({ defaultOptions: { queries: { retry: 1 } } });
createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={client}>
      <KitProvider>
        <App />
      </KitProvider>
    </QueryClientProvider>
  </StrictMode>,
);
// What it showed last stands until what came since is there.
startQuick({ refresh: () => void client.invalidateQueries() });
