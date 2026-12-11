// Finishes and checks the built launcher (dist/, the Worker's assets directory, ../wrangler.toml [assets]) with the
// shared tools/bundle-size/finish-dist.mjs: _headers copied in (the headers of /_/assets/*, which the asset layer serves
// without the Worker), the page at dist/_/index.html and its files under dist/_/assets/ (what run_worker_first expects),
// no cross-origin reference, inline script or data: module, and the JavaScript within js-budget.mjs.
import { fileURLToPath } from 'node:url';
import { finishDist } from '../../../tools/bundle-size/finish-dist.mjs';
import { jsBudgetProblem } from './js-budget.mjs';

finishDist({ web: fileURLToPath(new URL('../', import.meta.url)), base: '_/', jsBudgetProblem });
