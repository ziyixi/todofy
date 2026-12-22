// The deploy wrapper (../deploy-vars.mjs): the shared cases (tools/cloud-config/tests/deploy-vars-cases.mjs) with the
// traces app's one input, the Fleet report key, in place of an owner. Synthetic values only; the wrapper runs a stub
// instead of wrangler.
import { ingestDigest } from '../../../tools/cloud-config/trace-export.mjs';
import { buildCase, commandCase, execCase, markerCase } from '../../../tools/cloud-config/tests/deploy-vars-cases.mjs';
import * as wrapper from '../deploy-vars.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

const KEY = 'ab'.repeat(32);
const OLD_KEY = 'cd'.repeat(32);
const environment = () => ({ GITHUB_SHA: 'c'.repeat(40), FLEET_REPORT_HMAC_KEY: KEY });
const app = { wrapper, url: import.meta.url, owner: 'FLEET_REPORT_HMAC_KEY', environment };

markerCase(app, ['FLEET_REPORT_HMAC_KEY', 'FLEET_REPORT_HMAC_KEY_PREVIOUS']);
buildCase(app, { BUILD_SHA: 'c'.repeat(40) });
commandCase(app);
execCase(app);

test('the secrets file holds only the digests; the previous one is cleared when no key is being replaced', () => {
  const { generateSecrets, SettingError } = wrapper;
  assert.deepEqual(generateSecrets(environment()), {
    INGEST_TOKEN_SHA256: ingestDigest(KEY),
    INGEST_TOKEN_SHA256_PREVIOUS: ' ',
  });
  assert.deepEqual(generateSecrets({ ...environment(), FLEET_REPORT_HMAC_KEY_PREVIOUS: OLD_KEY }), {
    INGEST_TOKEN_SHA256: ingestDigest(KEY),
    INGEST_TOKEN_SHA256_PREVIOUS: ingestDigest(OLD_KEY),
  });
  for (const value of [undefined, '', 'ab', 'x'.repeat(64)])
    assert.throws(() => generateSecrets({ ...environment(), FLEET_REPORT_HMAC_KEY: value }), SettingError);
});
