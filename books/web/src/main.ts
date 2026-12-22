/** The page's entry: the shared tokens, shell, controls and charts, its own styles, then the app on #app. */
import '@ziyixi/ui-tokens/tokens.css';
import '@ziyixi/ui-shell/shell.css';
import '@ziyixi/ui-kit/kit.css';
import '@ziyixi/ui-charts/charts.css';
import './styles/shelf.css';
import './styles/reader.css';
import './styles/text.css';
import { App } from './app.ts';

const root = document.getElementById('app');
if (root !== null) void new App(root).start();
