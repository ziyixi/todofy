/** The page's entry: the shared tokens, shell, controls and charts, its own styles, then the app on #app. */
import '@ziyixi/ui-tokens/tokens.css';
import '@ziyixi/ui-shell/shell.css';
import '@ziyixi/ui-kit/kit.css';
import '@ziyixi/ui-charts/charts.css';
import './styles/shelf.css';
import './styles/reader.css';
import './styles/text.css';
import { startOffline } from '@ziyixi/offline-shell';
import { askPicturesAgain } from './again.ts';
import { App } from './app.ts';

const root = document.getElementById('app');
if (root !== null) {
  askPicturesAgain(document);
  const app = new App(root);
  void app.start();
  const shell = startOffline({ onUpdate: () => app.renew(() => shell.apply()) });
  // An app on the home screen may keep its books when the device runs short of room; a browser's tab does not ask.
  if (matchMedia('(display-mode: standalone)').matches) void navigator.storage.persist().catch(() => undefined);
}
