// The deploy wrapper (../deploy-vars.mjs): the shared cases (tools/cloud-config/tests/deploy-vars-cases.mjs) with the
// watch app's inputs, and no real deploy with the AUD placeholder (since W2, the first deploy). Synthetic values only;
// the wrapper runs a stub instead of wrangler. (The owner rules are compared with the dashboard's wrapper in
// .github/scripts/test_wrangler_configs.py: an app reads no other app.)
import * as wrapper from '../deploy-vars.mjs';
import {
  buildCase,
  commandCase,
  execCase,
  guardCase,
  markerCase,
  ownerSecretsCase,
} from '../../../tools/cloud-config/tests/deploy-vars-cases.mjs';

function environment() {
  return {
    GITHUB_SHA: 'c'.repeat(40),
    WATCH_ACCESS_OWNER: 'owner@example.org',
    WATCH_ACCESS_OWNER_ALIASES: 'alias@example.org, second@example.net',
  };
}
const app = { wrapper, url: import.meta.url, owner: 'WATCH_ACCESS_OWNER', environment };

markerCase(app);
buildCase(app, { BUILD_SHA: 'c'.repeat(40) });
ownerSecretsCase(app);
guardCase(app, { ACCESS_AUDIENCE: 'zeros' });
commandCase(app);
execCase(app);
