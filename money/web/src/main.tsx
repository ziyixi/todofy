import '@ziyixi/ui-tokens/tokens.css';
import '@ziyixi/ui-shell/shell.css';
import '@ziyixi/ui-kit/kit.css';
import '@ziyixi/ui-charts/charts.css';
import './style.css';
import { openPage } from '@ziyixi/query-kit';
import { KitProvider } from '@ziyixi/ui-kit';
import { App } from './App.tsx';

openPage(
  <KitProvider>
    <App />
  </KitProvider>,
);
