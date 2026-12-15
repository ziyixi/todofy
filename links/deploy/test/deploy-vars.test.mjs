// The deploy wrapper (../deploy-vars.mjs): the shared cases (tools/cloud-config/tests/deploy-vars-cases.mjs) with the
// links app's inputs, and no real deploy with a placeholder. Synthetic values only; the wrapper runs a stub instead of
// wrangler. (The owner rules are compared with the dashboard's wrapper in .github/scripts/test_wrangler_configs.py: an
// app reads no other app.)
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
    LINKS_ACCESS_OWNER: 'owner@example.org',
    LINKS_ACCESS_OWNER_ALIASES: 'alias@example.org, second@example.net',
  };
}
const app = { wrapper, url: import.meta.url, owner: 'LINKS_ACCESS_OWNER', environment };

markerCase(app);
buildCase(app, { BUILD_SHA: 'c'.repeat(40) });
ownerSecretsCase(app);

test('since L2 the committed config holds the real D1 id and Access AUD', () => {
  assert.equal(wrapper.placeholderIn(readFileSync(wrapper.CONFIG, 'utf8')), null);
});

// A revert to the L1 config (either placeholder back) refuses a real deploy again; the dry run stays allowed.
guardCase(app, { database_id: 'zeros', ACCESS_AUDIENCE: 'zeros' });
commandCase(app);
execCase(app);
