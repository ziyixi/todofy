import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as wrapper from '../deploy-vars.mjs';
import { buildCase, commandCase, guardCase } from '../../../tools/cloud-config/tests/deploy-vars-cases.mjs';

const { CONFIG, generateSecrets, injectedVars } = wrapper;
const secrets = { ACCESS_OWNER: 'owner@example.test' };
const app = {
  wrapper,
  url: import.meta.url,
  environment: () => ({ GITHUB_SHA: 'c'.repeat(40), MODEL_ROUTER_MAINTENANCE_MODE: 'false' }),
};

buildCase(app, { BUILD_SHA: 'c'.repeat(40), MAINTENANCE_MODE: 'false' });
guardCase(app, { database_id: 'required', ACCESS_AUDIENCE: 'required' });
commandCase(app);

test('release requires its complete owner map and leaves owner-machine provider secrets out', () => {
  assert.deepEqual(generateSecrets({ MODEL_ROUTER_WORKER_SECRETS: JSON.stringify(secrets) }), {
    ...secrets,
    ACCESS_OWNER_ALIASES: ' ',
  });
  assert.throws(() => generateSecrets({}), /MODEL_ROUTER_WORKER_SECRETS/);
  for (const name of [
    'ANTHROPIC_API_KEY',
    'GEMINI_API_KEY',
    'OPENAI_API_KEY',
    'CODEX_ACCESS_CLIENT_ID',
    'CODEX_ACCESS_CLIENT_SECRET',
    'MODEL_ROUTER_NEWSLETTER_TOKEN',
  ]) {
    assert.throws(
      () => generateSecrets({ MODEL_ROUTER_WORKER_SECRETS: JSON.stringify({ ...secrets, [name]: 'synthetic' }) }),
      /MODEL_ROUTER_WORKER_SECRETS/,
    );
  }
});

test('every release requires an explicit maintenance true or false', () => {
  for (const value of ['true', 'false']) {
    assert.equal(
      injectedVars({ GITHUB_SHA: 'a'.repeat(40), MODEL_ROUTER_MAINTENANCE_MODE: value }).MAINTENANCE_MODE,
      value,
    );
  }
  for (const value of [undefined, '', 'TRUE', '0']) {
    assert.throws(
      () => injectedVars({ GITHUB_SHA: 'a'.repeat(40), MODEL_ROUTER_MAINTENANCE_MODE: value }),
      /MODEL_ROUTER_MAINTENANCE_MODE/,
    );
  }
});

test('production has one private domain and private storage without previews', () => {
  const config = readFileSync(CONFIG, 'utf8');
  assert.match(config, /workers_dev = false/);
  assert.match(config, /preview_urls = false/);
  assert.match(config, /run_worker_first = true/);
  assert.match(config, /binding = "REQUEST_BODIES"/);
  assert.match(config, /new_sqlite_classes = \["RouterEngine"\]/);
  assert.doesNotMatch(config, /\[env\.|keep_vars|DEV_AUTH_BYPASS/);
});
