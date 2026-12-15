// The deploy wrapper (../deploy-vars.mjs): the shared cases (tools/cloud-config/tests/deploy-vars-cases.mjs) with
// recall's inputs, no real deploy without the Access AUD, and never a machine token's digest in a secrets file.
// Synthetic values only; the wrapper runs a stub instead of wrangler. (The owner rules are compared with the
// dashboard's wrapper in .github/scripts/test_wrangler_configs.py: an app reads no other app.)
import * as wrapper from '../deploy-vars.mjs';
import {
  buildCase,
  commandCase,
  execCase,
  guardCase,
  markerCase,
  ownerOnlyCases,
  ownerSecretsCase,
} from '../../../tools/cloud-config/tests/deploy-vars-cases.mjs';

function environment() {
  return {
    GITHUB_SHA: 'c'.repeat(40),
    RECALL_ACCESS_OWNER: 'owner@example.org',
    RECALL_ACCESS_OWNER_ALIASES: 'alias@example.org, second@example.net',
  };
}
const app = { wrapper, url: import.meta.url, owner: 'RECALL_ACCESS_OWNER', environment };

markerCase(app);
buildCase(app, { BUILD_SHA: 'c'.repeat(40) });
ownerSecretsCase(app);
guardCase(app, { ACCESS_AUDIENCE: 'required' });
commandCase(app);
execCase(app);
// The machine tokens' digests (INGEST_TOKEN_SHA256, EXPORT_TOKEN_SHA256 and their _PREVIOUS) live in RecallState or
// come from the owner's machine.
ownerOnlyCases(app, {
  sample: 'a'.repeat(64),
  spec: new URL('../../../tools/cloud-config/secrets/recall.json', import.meta.url),
  manifest: new URL('../../app.toml', import.meta.url),
});
