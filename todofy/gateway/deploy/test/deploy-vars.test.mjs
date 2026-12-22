// The gateway's deploy wrapper (../deploy-vars.mjs): the shared cases (tools/cloud-config/tests/deploy-vars-cases.mjs)
// with its switch and the owner's addresses. Synthetic values only; the wrapper runs a stub instead of wrangler.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as wrapper from '../deploy-vars.mjs';
import {
  buildCase,
  commandCase,
  execCase,
  markerCase,
  ownerSecretsCase,
} from '../../../../tools/cloud-config/tests/deploy-vars-cases.mjs';

function environment() {
  return {
    GITHUB_SHA: 'c'.repeat(40),
    TODOFY_MAINTENANCE_MODE: 'false',
    TODOFY_ACCESS_OWNER: 'owner@example.org',
    TODOFY_ACCESS_OWNER_ALIASES: 'alias@example.org, second@example.net',
  };
}
const app = { wrapper, url: import.meta.url, owner: 'TODOFY_ACCESS_OWNER', environment };

markerCase(app);
buildCase(app, { MAINTENANCE_MODE: 'false', BUILD_SHA: 'c'.repeat(40) });
ownerSecretsCase(app);
commandCase(app);
execCase(app);

test('MAINTENANCE_MODE must be exactly true or false', () => {
  assert.equal(wrapper.injectedVars({ ...environment(), TODOFY_MAINTENANCE_MODE: 'true' }).MAINTENANCE_MODE, 'true');
  for (const value of [undefined, '', '1', 'True', 'false '])
    assert.throws(
      () => wrapper.injectedVars({ ...environment(), TODOFY_MAINTENANCE_MODE: value }),
      /deploy setting: TODOFY_MAINTENANCE_MODE$/,
      JSON.stringify(value),
    );
});

test('a provider key cannot come in with the map', () => {
  const map = { TODOFY_WORKER_SECRETS: JSON.stringify({ GEMINI_API_KEY: 'synthetic' }) };
  assert.throws(() => wrapper.generateSecrets({ ...environment(), ...map }), /deploy setting: TODOFY_WORKER_SECRETS$/);
});
