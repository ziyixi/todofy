// Finishes and checks the built UI (dist/, the Worker's assets directory, ../wrangler.toml [assets]) with the shared
// tools/bundle-size/finish-dist.mjs: _headers copied in, the page at dist/index.html and its files under dist/assets/,
// no cross-origin reference, inline script or data: module, and the JavaScript within the guard every UI shares.
import { fileURLToPath } from 'node:url';
import { finishDist } from '../../../tools/bundle-size/finish-dist.mjs';

finishDist({ web: fileURLToPath(new URL('../', import.meta.url)) });
