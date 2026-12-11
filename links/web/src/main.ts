/** The launcher's entry: the shared tokens and shell, its own styles, then the page (view.ts) mounted on #app. */
import '@ziyixi/ui-tokens/tokens.css';
import '@ziyixi/ui-shell/shell.css';
import './styles.css';
import { mountLauncher } from './view.ts';

const root = document.getElementById('app');
if (root !== null) void mountLauncher(root);
