// The core's deploy wrapper (../deploy-vars.mjs): the shared cases (tools/cloud-config/tests/deploy-vars-cases.mjs) with
// its two switches; it has no owner login, so its secrets file holds only its map. Synthetic values only; the wrapper
// runs a stub instead of wrangler.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as wrapper from '../deploy-vars.mjs';
import { buildCase, commandCase, execCase, markerCase } from '../../../tools/cloud-config/tests/deploy-vars-cases.mjs';

const MAP = 'TODOFY_CORE_WORKER_SECRETS';
const SWITCHES = ['TODOFY_MAINTENANCE_MODE', 'TODOFY_PROCESSING_PAUSED'];

function environment() {
  return { GITHUB_SHA: 'c'.repeat(40), TODOFY_MAINTENANCE_MODE: 'false', TODOFY_PROCESSING_PAUSED: 'true' };
}
const app = { wrapper, url: import.meta.url, owner: MAP, environment };

markerCase(app, []);
buildCase(app, { MAINTENANCE_MODE: 'false', PROCESSING_PAUSED: 'true', BUILD_SHA: 'c'.repeat(40) });
commandCase(app);
execCase(app);

test('a switch that is missing or not exactly true or false refuses the deploy by name', () => {
  for (const name of SWITCHES)
    for (const value of [undefined, '', '1', 'True', 'yes', 'false ', 'true\n'])
      assert.throws(
        () => wrapper.injectedVars({ ...environment(), [name]: value }),
        (error) => error instanceof wrapper.SettingError && error.setting === name,
        `${name} ${JSON.stringify(value)}`,
      );
});

test('the core has no secret: its file is empty, and a map may not bring one in', () => {
  assert.deepEqual(wrapper.generateSecrets(environment()), {});
  assert.deepEqual(wrapper.generateSecrets({ ...environment(), [MAP]: '{}' }), {});
  // An older map may still hold the keys the core gave up: they are dropped, not uploaded.
  const retired = { GEMINI_API_KEY: 'synthetic', TODOIST_API_KEY: '' };
  assert.deepEqual(wrapper.generateSecrets({ ...environment(), [MAP]: JSON.stringify(retired) }), {});
  for (const name of ['ANTHROPIC_API_KEY', 'ACCESS_OWNER'])
    assert.throws(
      () => wrapper.generateSecrets({ ...environment(), [MAP]: JSON.stringify({ [name]: 'synthetic' }) }),
      (error) => error instanceof wrapper.SettingError && error.setting === MAP,
      name,
    );
});
