import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { INJECTED, generateSecrets, injectedVars, placeholderIn, refusal, wranglerArgs } from '../deploy-vars.mjs';

const values = { ACCESS_OWNER: 'owner@example.test' };
test('Tasks deploys from its own complete secret map without another application’s legacy inputs', () => {
  assert.deepEqual(generateSecrets({ TASKS_WORKER_SECRETS: JSON.stringify(values) }), {
    ...values,
    ACCESS_OWNER_ALIASES: ' ',
  });
  assert.throws(
    () => generateSecrets({ TASKS_WORKER_SECRETS: JSON.stringify({ ...values, UNDECLARED: 'no' }) }),
    /TASKS_WORKER_SECRETS/,
  );
  assert.throws(() => generateSecrets({}), /TASKS_WORKER_SECRETS/);
});

test('deployment cannot target a different environment or an unprovisioned database', () => {
  assert.match(refusal(['wrangler', 'deploy', '--env', 'other']), /--env/);
  assert.equal(placeholderIn('database_id = "00000000-0000-0000-0000-000000000000"'), 'database_id');
  assert.equal(placeholderIn('ACCESS_AUDIENCE = "' + '0'.repeat(64) + '"'), 'ACCESS_AUDIENCE');
});

test('every deploy names the commit and the code tree the web bundle is stamped with', () => {
  const env = { GITHUB_SHA: 'a'.repeat(40), BUILD_SOURCE_TREE: 'c'.repeat(40) };
  assert.deepEqual(
    INJECTED.map(({ name, from, kind }) => [name, from, kind]),
    [
      ['BUILD_SHA', 'GITHUB_SHA', 'build'],
      ['BUILD_TREE', 'BUILD_SOURCE_TREE', 'build'],
    ],
  );
  assert.deepEqual(wranglerArgs(env), [
    '--var',
    `BUILD_SHA:${'a'.repeat(40)}`,
    '--var',
    `BUILD_TREE:${'c'.repeat(40)}`,
  ]);
  // A repair deploys its recorded source: that commit, and that commit's tree.
  assert.deepEqual(injectedVars({ ...env, BUILD_SOURCE_SHA: 'b'.repeat(40) }), {
    BUILD_SHA: 'b'.repeat(40),
    BUILD_TREE: 'c'.repeat(40),
  });
  // Wrangler deletes a var a deploy does not send, so a missing or malformed tree refuses the deploy.
  for (const tree of [undefined, '', 'c'.repeat(39), 'C'.repeat(40), 'c'.repeat(41)]) {
    assert.throws(() => injectedVars({ ...env, BUILD_SOURCE_TREE: tree }), { setting: 'BUILD_SOURCE_TREE' });
  }
  const header = readFileSync(new URL('../deploy-vars.mjs', import.meta.url), 'utf8');
  assert.match(header, /^\/\/ deploy-vars-inputs exec: GITHUB_SHA BUILD_SOURCE_TREE$/m);
});
