/**
 * The launcher's entry: the shared tokens, shell and component kit, its own styles, then the page (view.ts) mounted
 * on #app.
 */
import '@ziyixi/ui-tokens/tokens.css';
import '@ziyixi/ui-shell/shell.css';
import '@ziyixi/ui-kit/kit.css';
import './styles.css';
import { startQuick } from '@ziyixi/offline-shell/quick';
import { mountLauncher } from './view.ts';

const root = document.getElementById('app');
if (root !== null) void mountLauncher(root, undefined, (refresh) => startQuick({ refresh, base: '/_/' }));
