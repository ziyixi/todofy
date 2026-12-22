/**
 * The UI's entry: the shared tokens, shell, component kit and charts, its own styles, then the app (app.ts) mounted on #app.
 */
import '@ziyixi/ui-tokens/tokens.css';
import '@ziyixi/ui-shell/shell.css';
import '@ziyixi/ui-kit/kit.css';
import '@ziyixi/ui-charts/charts.css';
import './styles.css';
import './picker/picker.css';
import { startQuick } from '@ziyixi/offline-shell/quick';
import { mountApp } from './app.ts';

const root = document.getElementById('app');
if (root !== null) void mountApp(root);
// The page and its files alone: what the owner watches is never kept on the device (api.ts).
startQuick();
