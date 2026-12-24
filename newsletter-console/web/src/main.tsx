import { startQuick } from '@ziyixi/offline-shell/quick';
import { openPage } from '@ziyixi/query-kit';
import { App } from './App.tsx';
const client = openPage(<App />);
// What it showed last stands until what came since is there.
startQuick({ queries: client });
