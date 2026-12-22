/** The page's entry: the shared tokens, bar, controls and charts, its own styles, then the app on #app. */
import '@ziyixi/ui-tokens/tokens.css';
import '@ziyixi/ui-shell/shell.css';
import '@ziyixi/ui-kit/kit.css';
import '@ziyixi/ui-charts/charts.css';
import './styles/shelf.css';
import './styles/reader.css';
import { alone } from './alone.ts';
import { App } from './app.ts';

const root = document.getElementById('app');
if (root !== null)
  void alone(root, () => {
    const app = new App(root);
    void app.start();
    return () => app.stop();
  });
