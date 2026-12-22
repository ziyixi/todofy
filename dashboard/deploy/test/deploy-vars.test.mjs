// The deploy wrapper (../deploy-vars.mjs) of the Worker "home": the shared cases
// (tools/cloud-config/tests/deploy-vars-cases.mjs) with Home's inputs, and its own: the canary switch, the passkey
// window and recovery, and its further secrets. Synthetic values only; the wrapper runs a stub instead of wrangler.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as wrapper from '../deploy-vars.mjs';
import {
  buildCase,
  commandCase,
  execCase,
  markerCase,
  ownerSecretsCase,
} from '../../../tools/cloud-config/tests/deploy-vars-cases.mjs';

const { PASSKEY_WINDOW_MAX_HOURS, SettingError, deployTokenReused, generateSecrets, injectedVars, wranglerArgs } =
  wrapper;

// Synthetic values only.
function environment() {
  return {
    GITHUB_SHA: 'c'.repeat(40),
    DASHBOARD_CANARY_ENABLED: 'true',
    DASHBOARD_ACCESS_OWNER: 'owner@example.org',
    DASHBOARD_ACCESS_OWNER_ALIASES: 'alias@example.org, second@example.net',
    DASHBOARD_CF_ANALYTICS_TOKEN: 'synthetic_analytics-token-0000000000000',
  };
}

/** Asserts that the secrets of the environment with `fields` are refused, naming only the setting `name`. */
function refused(name, fields, label) {
  assert.throws(
    () => generateSecrets(withFields(fields)),
    (error) => error instanceof SettingError && error.message === `Invalid or missing deploy setting: ${name}`,
    label ?? name,
  );
}

/** The environment with `fields`; an undefined one is not set at all. */
function withFields(fields) {
  return Object.fromEntries(Object.entries({ ...environment(), ...fields }).filter(([, value]) => value !== undefined));
}

const app = { wrapper, url: import.meta.url, owner: 'DASHBOARD_ACCESS_OWNER', environment };

markerCase(app, [
  'DASHBOARD_ACCESS_OWNER',
  'DASHBOARD_ACCESS_OWNER_ALIASES',
  'DASHBOARD_CF_ANALYTICS_TOKEN',
  'DASHBOARD_GITHUB_ACTIONS_TOKEN',
  'DASHBOARD_OPS_FIX_GRANT_KEY',
  'DASHBOARD_ALERT_MAIL_API_KEY',
  'DASHBOARD_ALERT_MAIL_FROM',
]);
buildCase(app, {
  CANARY_ENABLED: 'true',
  PASSKEY_REGISTRATION_UNTIL: 'closed',
  PASSKEY_RECOVERY: 'off',
  BUILD_SHA: 'c'.repeat(40),
});

test('a stopped canary is sent as false, in the same flag order', () => {
  assert.deepEqual(wranglerArgs({ ...environment(), DASHBOARD_CANARY_ENABLED: 'false' }), [
    '--var',
    'CANARY_ENABLED:false',
    '--var',
    'PASSKEY_REGISTRATION_UNTIL:closed',
    '--var',
    'PASSKEY_RECOVERY:off',
    '--var',
    `BUILD_SHA:${'c'.repeat(40)}`,
  ]);
});

test('the passkey recovery: reset, else off for unset, empty or off; anything else refused', () => {
  const recovery = (value) => {
    return injectedVars(withFields({ DASHBOARD_PASSKEY_RECOVERY: value })).PASSKEY_RECOVERY;
  };
  assert.equal(recovery('reset'), 'reset');
  for (const value of [undefined, '', 'off']) assert.equal(recovery(value), 'off', JSON.stringify(value));
  for (const value of ['Reset', ' reset', 'true', 'on'])
    assert.throws(() => recovery(value), /deploy setting: DASHBOARD_PASSKEY_RECOVERY$/, value);
});

test('the passkey window: closed unless an instant at most 2 hours after the deploy; a past one is closed, anything else refused', () => {
  const now = Date.parse('2026-12-01T12:00:00Z');
  const window = (value) => {
    return injectedVars(withFields({ DASHBOARD_PASSKEY_REGISTRATION_UNTIL: value }), now).PASSKEY_REGISTRATION_UNTIL;
  };
  assert.equal(PASSKEY_WINDOW_MAX_HOURS, 2);
  // A deleted, emptied or stale variable can only keep the window shut.
  for (const value of [undefined, '', 'closed', '2026-12-01T12:00:00Z', '2026-11-30T00:00:00Z'])
    assert.equal(window(value), 'closed', JSON.stringify(value));
  assert.equal(window('2026-12-01T13:00:00Z'), '2026-12-01T13:00:00Z');
  assert.equal(window('2026-12-01T14:00:00Z'), '2026-12-01T14:00:00Z');
  for (const value of [
    '2026-12-01T14:00:01Z',
    '2026-12-02T12:00:00Z',
    'open',
    'Closed',
    ' closed',
    '2026-12-01T13:00:00.000Z',
    '2026-12-01T13:00:00+01:00',
    '2026-02-30T00:00:00Z',
    '1764594000',
  ]) {
    assert.throws(() => window(value), /deploy setting: DASHBOARD_PASSKEY_REGISTRATION_UNTIL$/, value);
  }
});

test('the canary switch: exactly true or false; unset, empty or anything else is refused', () => {
  assert.equal(injectedVars({ ...environment(), DASHBOARD_CANARY_ENABLED: 'true' }).CANARY_ENABLED, 'true');
  assert.equal(injectedVars({ ...environment(), DASHBOARD_CANARY_ENABLED: 'false' }).CANARY_ENABLED, 'false');
  // An empty value is a deleted or renamed GitHub variable: it must not turn stopped canaries back on.
  for (const value of ['', 'False', 'TRUE', '0', '1', 'no', 'off', ' false', 'false ', 'false\n', 'yes', undefined]) {
    const env = withFields({ DASHBOARD_CANARY_ENABLED: value });
    assert.throws(() => injectedVars(env), /deploy setting: DASHBOARD_CANARY_ENABLED$/, JSON.stringify(value));
  }
});

ownerSecretsCase(app, { CF_ANALYTICS_TOKEN: 'synthetic_analytics-token-0000000000000' });

test('the analytics token is required and refused when malformed', () => {
  for (const value of [undefined, 'short', 'token with spaces 000000000'])
    refused('DASHBOARD_CF_ANALYTICS_TOKEN', { DASHBOARD_CF_ANALYTICS_TOKEN: value }, JSON.stringify(value));
});

// [what, the Worker secret, a valid value, another one, malformed ones].
for (const [what, secret, valid, other, malformed] of [
  [
    'the read-only GitHub token',
    'GITHUB_ACTIONS_TOKEN',
    `github_pat_${'A1_'.repeat(20)}`,
    `github_pat_${'m'.repeat(30)}`,
    [
      'short_token',
      'github_pat_with-a-dash-0000000000',
      ` github_pat_${'A1_'.repeat(20)}`,
      `github_pat_${'A1_'.repeat(20)}\n`,
      'x'.repeat(256),
    ],
  ],
  [
    'the Ops-Fix-Grant signing seed (64 hex)',
    'OPS_FIX_GRANT_KEY',
    'a1'.repeat(32),
    'b2'.repeat(32),
    ['short', 'A'.repeat(64), 'z'.repeat(64), '0'.repeat(63), '0'.repeat(65)],
  ],
]) {
  test(`${what} is sent only when set, over the map, and refused when malformed`, () => {
    const setting = `DASHBOARD_${secret}`;
    const sent = (fields) => generateSecrets(withFields(fields));
    assert.equal(sent({ [setting]: valid })[secret], valid);
    // Unset or empty sends nothing: the Worker keeps what the map or an earlier deploy gave it.
    for (const value of [undefined, '']) assert.ok(!Object.hasOwn(sent({ [setting]: value }), secret));
    const DASHBOARD_WORKER_SECRETS = JSON.stringify({ [secret]: other });
    assert.equal(sent({ DASHBOARD_WORKER_SECRETS })[secret], other);
    assert.equal(sent({ DASHBOARD_WORKER_SECRETS, [setting]: valid })[secret], valid);
    for (const value of malformed) refused(setting, { [setting]: value });
  });
}

test('the fallback mail sender is sent only when both are set, and refused when malformed or half set', () => {
  const key = 're_synthetic_' + 'k'.repeat(20);
  const from = 'Home <home@example.org>';
  const mail = (DASHBOARD_ALERT_MAIL_API_KEY, DASHBOARD_ALERT_MAIL_FROM) =>
    withFields({ DASHBOARD_ALERT_MAIL_API_KEY, DASHBOARD_ALERT_MAIL_FROM });
  const secrets = generateSecrets(mail(key, from));
  assert.equal(secrets.ALERT_MAIL_API_KEY, key);
  assert.equal(secrets.ALERT_MAIL_FROM, from);
  const unset = generateSecrets(mail('', ''));
  assert.ok(!Object.hasOwn(unset, 'ALERT_MAIL_API_KEY') && !Object.hasOwn(unset, 'ALERT_MAIL_FROM'));
  for (const [name, ...values] of [
    ['DASHBOARD_ALERT_MAIL_FROM', key, undefined],
    ['DASHBOARD_ALERT_MAIL_API_KEY', undefined, from],
    ['DASHBOARD_ALERT_MAIL_API_KEY', 'sk_not_resend_000000', from],
    ['DASHBOARD_ALERT_MAIL_FROM', key, 'Home <home@example.org>\nBcc: x@example.org'],
    ['DASHBOARD_ALERT_MAIL_FROM', key, 'not an address'],
  ])
    refused(name, mail(...values));
});

test("a value the Worker secrets map carries over Cloudflare's per-variable bound is refused, naming the map only", () => {
  const map = (value) => ({
    DASHBOARD_WORKER_SECRETS: JSON.stringify({
      ACCESS_OWNER: 'owner@example.org',
      CF_ANALYTICS_TOKEN: 'synthetic_analytics-token-0000000000000',
      PRIVATE_CATALOG: value,
    }),
  });
  assert.equal(generateSecrets(withFields(map('x'.repeat(5120)))).PRIVATE_CATALOG, 'x'.repeat(5120));
  for (const value of ['x'.repeat(5121), '\u00e9'.repeat(2561)]) refused('DASHBOARD_WORKER_SECRETS', map(value));
});

test('reusing the deploy token as the analytics token is flagged, not refused', () => {
  const token = environment().DASHBOARD_CF_ANALYTICS_TOKEN;
  assert.equal(generateSecrets({ ...environment(), CF_API_TOKEN: token }).CF_ANALYTICS_TOKEN, token);
  assert.equal(deployTokenReused({ ...environment(), CF_API_TOKEN: token }), true);
  assert.equal(deployTokenReused({ ...environment(), CF_API_TOKEN: ` ${token}\n` }), true);
  assert.equal(deployTokenReused({ ...environment(), CF_API_TOKEN: 'synthetic-deploy-token-0000000000000000' }), false);
  assert.equal(deployTokenReused({ ...environment(), CF_API_TOKEN: '' }), false);
  assert.equal(deployTokenReused(environment()), false);
  const env = { ...environment(), CF_API_TOKEN: 'synthetic-deploy-token-0000000000000000' };
  assert.ok(!JSON.stringify([injectedVars(env), generateSecrets(env)]).includes('synthetic-deploy-token'));
});

commandCase(app);
execCase(app);
