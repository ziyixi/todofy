import '@ziyixi/ui-tokens/tokens.css';
import '@ziyixi/ui-shell/shell.css';
import '@ziyixi/ui-kit/kit.css';
import '@ziyixi/ui-charts/charts.css';
import './styles.css';
import { startQuick } from '@ziyixi/offline-shell/quick';
import { KitProvider } from '@ziyixi/ui-kit';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';

const root = document.getElementById('root');
if (root === null) throw new Error('index.html has no #root');
createRoot(root).render(
  <StrictMode>
    <KitProvider>
      <App />
    </KitProvider>
  </StrictMode>,
);
startQuick();
