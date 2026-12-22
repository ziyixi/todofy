import { QueryClientProvider } from '@tanstack/react-query';
import { startQuick } from '@ziyixi/offline-shell/quick';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, RouterProvider } from 'react-router';
import { createQueryClient } from './queryClient';
import { routes } from './routes';
import '@ziyixi/ui-tokens/tokens.css';
import '@ziyixi/ui-shell/shell.css';
import '@ziyixi/ui-kit/kit.css';
import '@ziyixi/ui-charts/charts.css';
import './styles/tokens.css';
import './styles/app.css';

const router = createBrowserRouter(routes);
const client = createQueryClient();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
// What it showed last stands until what came since is there.
startQuick({ refresh: () => void client.invalidateQueries() });
