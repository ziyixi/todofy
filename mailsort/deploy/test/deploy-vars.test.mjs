// The deploy wrapper (../deploy-vars.mjs): the shared cases (tools/cloud-config/tests/deploy-vars-cases.mjs) with
// mailsort's inputs (MODE among them), no real deploy without the Access AUD, and never the owner's Gmail grant in a
// secrets file. Synthetic values only; the wrapper runs a stub instead of wrangler. (The owner rules are compared with
// the dashboard's wrapper in .github/scripts/test_wrangler_configs.py: an app reads no other app.)
import test from 'node:test';
import assert from 'node:assert/strict';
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

const { SettingError, generateSecrets, injectedVars } = wrapper;

function environment() {
  return {
    GITHUB_SHA: 'c'.repeat(40),
    MAILSORT_MODE: 'shadow',
    MAILSORT_ACCESS_OWNER: 'owner@example.org',
    MAILSORT_ACCESS_OWNER_ALIASES: 'alias@example.org, second@example.net',
  };
}
const app = { wrapper, url: import.meta.url, owner: 'MAILSORT_ACCESS_OWNER', environment };

markerCase(app);
buildCase(app, { MODE: 'shadow', BUILD_SHA: 'c'.repeat(40) });

test('the mode is live, shadow or off; anything else is refused', () => {
  for (const value of ['live', 'shadow', 'off'])
    assert.equal(injectedVars({ ...environment(), MAILSORT_MODE: value }).MODE, value);
  for (const value of ['LIVE', 'on', '', undefined]) {
    const env = { ...environment(), MAILSORT_MODE: value };
    if (value === undefined) delete env.MAILSORT_MODE;
    assert.throws(() => injectedVars(env), /deploy setting: MAILSORT_MODE$/, JSON.stringify(value));
  }
});

ownerSecretsCase(app);
guardCase(app, { ACCESS_AUDIENCE: 'required' });
commandCase(app);
execCase(app);
// The Gmail grant (GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN) comes only from the owner's mint-token run.
ownerOnlyCases(app, {
  sample: 'synthetic',
  spec: new URL('../../../tools/cloud-config/secrets/mailsort.json', import.meta.url),
  manifest: new URL('../../app.toml', import.meta.url),
});

test('retired model connections cannot enter the caller secret map', () => {
  for (const name of [
    'ANTHROPIC_API_KEY',
    'CODEX_ENDPOINT_TOKEN',
    'CODEX_ACCESS_CLIENT_ID',
    'CODEX_ACCESS_CLIENT_SECRET',
  ]) {
    const env = {
      ...environment(),
      MAILSORT_WORKER_SECRETS: JSON.stringify({ ACCESS_OWNER: 'owner@example.org', [name]: 'synthetic-retired-key' }),
    };
    assert.throws(
      () => generateSecrets(env),
      (error) => error instanceof SettingError && error.setting === 'MAILSORT_WORKER_SECRETS',
      name,
    );
  }
});
