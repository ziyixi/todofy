import '@ziyixi/ui-tokens/tokens.css';
import '@ziyixi/ui-shell/shell.css';
import '@ziyixi/ui-kit/kit.css';
import '@ziyixi/ui-charts/charts.css';
import './style.css';
import { QueryClientProvider } from '@tanstack/react-query';
import { startQuick } from '@ziyixi/offline-shell/quick';
import { KitProvider } from '@ziyixi/ui-kit';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { pageClient } from './client.ts';

const root = document.getElementById('root');
if (root === null) throw new Error('index.html has no #root');
const client = pageClient();
createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={client}>
      <KitProvider>
        <App />
      </KitProvider>
    </QueryClientProvider>
  </StrictMode>,
);
// The page and its files alone: what the ledger says is never kept on the device (api.ts).
startQuick();
