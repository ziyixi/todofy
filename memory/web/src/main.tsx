import '@ziyixi/ui-tokens/tokens.css';
import '@ziyixi/ui-shell/shell.css';
import '@ziyixi/ui-kit/kit.css';
import '@ziyixi/ui-charts/charts.css';
import './style.css';
import { startQuick } from '@ziyixi/offline-shell/quick';
import { openPage } from '@ziyixi/query-kit';
import { KitProvider } from '@ziyixi/ui-kit';
import { App } from './App.tsx';

openPage(
  <KitProvider>
    <App />
  </KitProvider>,
);
// The page and its files alone: no answer is kept on the device (api.ts).
startQuick();
