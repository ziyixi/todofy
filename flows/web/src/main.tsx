import '@ziyixi/ui-tokens/tokens.css';
import '@ziyixi/ui-shell/shell.css';
import '@ziyixi/ui-kit/kit.css';
import '@ziyixi/ui-charts/charts.css';
import './style.css';
import { KitProvider } from '@ziyixi/ui-kit';
import { openPage } from '@ziyixi/query-kit';
import { startQuick } from '@ziyixi/offline-shell/quick';
import { App } from './App.tsx';

openPage(
  <KitProvider>
    <App />
  </KitProvider>,
);
startQuick();
