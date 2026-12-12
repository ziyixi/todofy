import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONFIG,
  INJECTED,
  PASSKEY_WINDOW_MAX_HOURS,
  SettingError,
  deployTokenReused,
  generateSecrets,
  injectedVars,
  refusal,
  run,
  wranglerArgs,
} from '../deploy-vars.mjs';

// CLI children keep their minimal environment and use the pinned interpreter directly.
const NODE_EXECUTABLE = process.env.JS_BINARY__NODE_BINARY ?? process.execPath;

const WRAPPER = fileURLToPath(new URL('../deploy-vars.mjs', import.meta.url));
const WORKER = fileURLToPath(new URL('../../worker/', import.meta.url));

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

test('the marker lists every input of each mode', () => {
  const marked = {};
  for (const [, mode, names] of readFileSync(WRAPPER, 'utf8').matchAll(/^\/\/ deploy-vars-inputs (\w+): (.+)$/gm)) {
    marked[mode] = [...(marked[mode] ?? []), ...names.trim().split(/\s+/)];
  }
  assert.deepEqual(marked, {
    exec: INJECTED.map(({ from }) => from),
    secrets: [
      'DASHBOARD_ACCESS_OWNER',
      'DASHBOARD_ACCESS_OWNER_ALIASES',
      'DASHBOARD_CF_ANALYTICS_TOKEN',
      'DASHBOARD_GITHUB_ACTIONS_TOKEN',
      'DASHBOARD_OPS_FIX_GRANT_KEY',
      'DASHBOARD_ALERT_MAIL_API_KEY',
      'DASHBOARD_ALERT_MAIL_FROM',
    ],
  });
});

test('the build, the canary switch, the passkey window and the recovery become --var flags', () => {
  assert.deepEqual(injectedVars(environment()), {
    CANARY_ENABLED: 'true',
    PASSKEY_REGISTRATION_UNTIL: 'closed',
    PASSKEY_RECOVERY: 'off',
    BUILD_SHA: 'c'.repeat(40),
  });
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
    const env = { ...environment(), DASHBOARD_PASSKEY_RECOVERY: value };
    if (value === undefined) delete env.DASHBOARD_PASSKEY_RECOVERY;
    return injectedVars(env).PASSKEY_RECOVERY;
  };
  assert.equal(recovery('reset'), 'reset');
  for (const value of [undefined, '', 'off']) assert.equal(recovery(value), 'off', JSON.stringify(value));
  for (const value of ['Reset', ' reset', 'true', 'on'])
    assert.throws(() => recovery(value), /deploy setting: DASHBOARD_PASSKEY_RECOVERY$/, value);
});

test('the passkey window: closed unless an instant at most 2 hours after the deploy; a past one is closed, anything else refused', () => {
  const now = Date.parse('2026-12-01T12:00:00Z');
  const window = (value) => {
    const env = { ...environment(), DASHBOARD_PASSKEY_REGISTRATION_UNTIL: value };
    if (value === undefined) delete env.DASHBOARD_PASSKEY_REGISTRATION_UNTIL;
    return injectedVars(env, now).PASSKEY_REGISTRATION_UNTIL;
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
    const env = { ...environment(), DASHBOARD_CANARY_ENABLED: value };
    if (value === undefined) delete env.DASHBOARD_CANARY_ENABLED;
    assert.throws(() => injectedVars(env), /deploy setting: DASHBOARD_CANARY_ENABLED$/, JSON.stringify(value));
  }
});

test('the build must be the 40-hex commit', () => {
  for (const value of ['main', 'C'.repeat(40), 'c'.repeat(39), '', undefined]) {
    const env = { ...environment(), GITHUB_SHA: value };
    if (value === undefined) delete env.GITHUB_SHA;
    assert.throws(() => injectedVars(env), /deploy setting: GITHUB_SHA$/, JSON.stringify(value));
  }
});

test('the secrets file holds the owner, aliases and analytics token', () => {
  assert.deepEqual(generateSecrets(environment()), {
    ACCESS_OWNER: 'owner@example.org',
    ACCESS_OWNER_ALIASES: 'alias@example.org,second@example.net',
    CF_ANALYTICS_TOKEN: 'synthetic_analytics-token-0000000000000',
  });
  // An emptied alias list replaces the previous secret with a single space.
  assert.equal(generateSecrets({ ...environment(), DASHBOARD_ACCESS_OWNER_ALIASES: '' }).ACCESS_OWNER_ALIASES, ' ');
  const cases = [
    ['DASHBOARD_ACCESS_OWNER', undefined],
    ['DASHBOARD_ACCESS_OWNER', 'not-an-email'],
    ['DASHBOARD_ACCESS_OWNER', '\u212aate@example.org'],
    ['DASHBOARD_ACCESS_OWNER', 'own\u00e9r@example.org'],
    ['DASHBOARD_ACCESS_OWNER', ' owner@example.org'],
    ['DASHBOARD_ACCESS_OWNER_ALIASES', undefined],
    ['DASHBOARD_ACCESS_OWNER_ALIASES', 'alias@example.org\ninjected'],
    ['DASHBOARD_ACCESS_OWNER_ALIASES', 'alias@example.org,\u212aim@example.net'],
    ['DASHBOARD_ACCESS_OWNER_ALIASES', 'a@example.org,a@example.org'],
    ['DASHBOARD_ACCESS_OWNER_ALIASES', Array.from({ length: 9 }, (_, i) => `a${i}@example.org`).join(',')],
    [
      'DASHBOARD_ACCESS_OWNER_ALIASES',
      Array.from({ length: 8 }, (_, i) => `${'x'.repeat(300)}${i}@example.org`).join(','),
    ],
    ['DASHBOARD_CF_ANALYTICS_TOKEN', undefined],
    ['DASHBOARD_CF_ANALYTICS_TOKEN', 'short'],
    ['DASHBOARD_CF_ANALYTICS_TOKEN', 'token with spaces 000000000'],
  ];
  for (const [name, value] of cases) {
    const env = Object.fromEntries(
      Object.entries({ ...environment(), [name]: value }).filter(([key]) => key !== name || value !== undefined),
    );
    assert.throws(
      () => generateSecrets(env),
      (error) => error instanceof SettingError && error.message === `Invalid or missing deploy setting: ${name}`,
      name,
    );
  }
});

test('the read-only GitHub token is sent only when set, over the map, and refused when malformed', () => {
  const token = 'github_pat_' + 'A1_'.repeat(20);
  assert.equal(
    generateSecrets({ ...environment(), DASHBOARD_GITHUB_ACTIONS_TOKEN: token }).GITHUB_ACTIONS_TOKEN,
    token,
  );
  // Unset or empty sends nothing: the Worker keeps what the map or an earlier deploy gave it.
  for (const value of [undefined, '']) {
    const env = { ...environment(), DASHBOARD_GITHUB_ACTIONS_TOKEN: value };
    if (value === undefined) delete env.DASHBOARD_GITHUB_ACTIONS_TOKEN;
    assert.ok(!Object.hasOwn(generateSecrets(env), 'GITHUB_ACTIONS_TOKEN'));
  }
  const map = JSON.stringify({ GITHUB_ACTIONS_TOKEN: 'github_pat_' + 'm'.repeat(30) });
  assert.equal(
    generateSecrets({ ...environment(), DASHBOARD_WORKER_SECRETS: map }).GITHUB_ACTIONS_TOKEN,
    'github_pat_' + 'm'.repeat(30),
  );
  assert.equal(
    generateSecrets({ ...environment(), DASHBOARD_WORKER_SECRETS: map, DASHBOARD_GITHUB_ACTIONS_TOKEN: token })
      .GITHUB_ACTIONS_TOKEN,
    token,
  );
  for (const value of [
    'short_token',
    'github_pat_with-a-dash-0000000000',
    ` ${token}`,
    `${token}\n`,
    'x'.repeat(256),
  ]) {
    assert.throws(
      () => generateSecrets({ ...environment(), DASHBOARD_GITHUB_ACTIONS_TOKEN: value }),
      (error) =>
        error instanceof SettingError &&
        error.message === 'Invalid or missing deploy setting: DASHBOARD_GITHUB_ACTIONS_TOKEN',
    );
  }
});

test('the optional Ops-Fix-Grant signing seed is sent only when valid 64-hex, over the map', () => {
  const seed = 'a1'.repeat(32);
  assert.equal(generateSecrets({ ...environment(), DASHBOARD_OPS_FIX_GRANT_KEY: seed }).OPS_FIX_GRANT_KEY, seed);
  for (const value of [undefined, '']) {
    const env = { ...environment(), DASHBOARD_OPS_FIX_GRANT_KEY: value };
    if (value === undefined) delete env.DASHBOARD_OPS_FIX_GRANT_KEY;
    assert.ok(!Object.hasOwn(generateSecrets(env), 'OPS_FIX_GRANT_KEY'));
  }
  const map = JSON.stringify({ OPS_FIX_GRANT_KEY: 'b2'.repeat(32) });
  assert.equal(generateSecrets({ ...environment(), DASHBOARD_WORKER_SECRETS: map }).OPS_FIX_GRANT_KEY, 'b2'.repeat(32));
  assert.equal(
    generateSecrets({ ...environment(), DASHBOARD_WORKER_SECRETS: map, DASHBOARD_OPS_FIX_GRANT_KEY: seed })
      .OPS_FIX_GRANT_KEY,
    seed,
  );
  for (const value of ['short', 'A'.repeat(64), 'z'.repeat(64), '0'.repeat(63), '0'.repeat(65)]) {
    assert.throws(
      () => generateSecrets({ ...environment(), DASHBOARD_OPS_FIX_GRANT_KEY: value }),
      (error) =>
        error instanceof SettingError &&
        error.message === 'Invalid or missing deploy setting: DASHBOARD_OPS_FIX_GRANT_KEY',
    );
  }
});

test('the fallback mail sender is sent only when both are set, and refused when malformed or half set', () => {
  const key = 're_synthetic_' + 'k'.repeat(20);
  const from = 'Home <home@example.org>';
  const secrets = generateSecrets({
    ...environment(),
    DASHBOARD_ALERT_MAIL_API_KEY: key,
    DASHBOARD_ALERT_MAIL_FROM: from,
  });
  assert.equal(secrets.ALERT_MAIL_API_KEY, key);
  assert.equal(secrets.ALERT_MAIL_FROM, from);
  const unset = generateSecrets({ ...environment(), DASHBOARD_ALERT_MAIL_API_KEY: '', DASHBOARD_ALERT_MAIL_FROM: '' });
  assert.ok(!Object.hasOwn(unset, 'ALERT_MAIL_API_KEY') && !Object.hasOwn(unset, 'ALERT_MAIL_FROM'));
  const cases = [
    ['DASHBOARD_ALERT_MAIL_FROM', { DASHBOARD_ALERT_MAIL_API_KEY: key }],
    ['DASHBOARD_ALERT_MAIL_API_KEY', { DASHBOARD_ALERT_MAIL_FROM: from }],
    [
      'DASHBOARD_ALERT_MAIL_API_KEY',
      { DASHBOARD_ALERT_MAIL_API_KEY: 'sk_not_resend_000000', DASHBOARD_ALERT_MAIL_FROM: from },
    ],
    [
      'DASHBOARD_ALERT_MAIL_FROM',
      { DASHBOARD_ALERT_MAIL_API_KEY: key, DASHBOARD_ALERT_MAIL_FROM: 'Home <home@example.org>\nBcc: x@example.org' },
    ],
    ['DASHBOARD_ALERT_MAIL_FROM', { DASHBOARD_ALERT_MAIL_API_KEY: key, DASHBOARD_ALERT_MAIL_FROM: 'not an address' }],
  ];
  for (const [name, extra] of cases) {
    assert.throws(
      () => generateSecrets({ ...environment(), ...extra }),
      (error) => error instanceof SettingError && error.message === `Invalid or missing deploy setting: ${name}`,
      name,
    );
  }
});

test("a value the Worker secrets map carries over Cloudflare's per-variable bound is refused, naming the map only", () => {
  const map = (value) => ({
    ...environment(),
    DASHBOARD_WORKER_SECRETS: JSON.stringify({
      ACCESS_OWNER: 'owner@example.org',
      CF_ANALYTICS_TOKEN: 'synthetic_analytics-token-0000000000000',
      PRIVATE_CATALOG: value,
    }),
  });
  assert.equal(generateSecrets(map('x'.repeat(5120))).PRIVATE_CATALOG, 'x'.repeat(5120));
  for (const value of ['x'.repeat(5121), '\u00e9'.repeat(2561)]) {
    assert.throws(
      () => generateSecrets(map(value)),
      (error) =>
        error instanceof SettingError &&
        error.message === 'Invalid or missing deploy setting: DASHBOARD_WORKER_SECRETS',
    );
  }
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

test('only a deploy of dashboard/wrangler.toml, without --env, --keep-vars or its own --var, may run', () => {
  const deploy = ['npx', '--no-install', 'wrangler', 'deploy'];
  assert.equal(refusal([...deploy, '--config', '../wrangler.toml', '--secrets-file', '/tmp/s.json'], WORKER), null);
  assert.equal(refusal([...deploy, '--dry-run', '--config=../wrangler.toml'], WORKER), null);
  for (const argv of [
    [],
    deploy,
    [...deploy, '--config', 'wrangler.toml'],
    [...deploy, '--config', '../../mail-hero/wrangler.toml'],
    [...deploy, '--config', '../wrangler.toml', '--env', 'production'],
    [...deploy, '--config', '../wrangler.toml', '-e', 'x'],
    [...deploy, '--config', '../wrangler.toml', '--keep-vars'],
    [...deploy, '--config', '../wrangler.toml', '--var', 'BUILD_SHA:x'],
    ['npx', 'wrangler', 'versions', 'deploy', '--config', '../wrangler.toml', '--env=x'],
  ])
    assert.notEqual(refusal(argv, WORKER), null, argv.join(' '));
});

test('exec runs the command unchanged plus the --var flags; secrets writes 0600 and never overwrites', () => {
  const dir = mkdtempSync(join(tmpdir(), 'home-deploy-vars-'));
  try {
    const out = join(dir, 'argv.json');
    const stub = join(dir, 'stub.mjs');
    writeFileSync(
      stub,
      `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)))\n`,
    );
    const config = relative(WORKER, CONFIG);
    const env = { PATH: process.env.PATH, ...environment() };
    const result = spawnSync(
      NODE_EXECUTABLE,
      ['--preserve-symlinks-main', WRAPPER, 'exec', '--', NODE_EXECUTABLE, stub, 'deploy', '--config', config],
      { cwd: WORKER, env, encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), [
      'deploy',
      '--config',
      config,
      ...wranglerArgs(environment()),
    ]);

    const secrets = join(dir, 'secrets.json');
    const written = spawnSync(NODE_EXECUTABLE, ['--preserve-symlinks-main', WRAPPER, 'secrets', secrets], {
      env,
      encoding: 'utf8',
    });
    assert.equal(written.status, 0, written.stderr);
    assert.equal(statSync(secrets).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(secrets, 'utf8')), generateSecrets(environment()));
    const again = spawnSync(NODE_EXECUTABLE, ['--preserve-symlinks-main', WRAPPER, 'secrets', secrets], {
      env,
      encoding: 'utf8',
    });
    assert.equal(again.status, 1);
    assert.match(again.stderr, /already exists/);

    const bad = join(dir, 'bad.json');
    const invalid = spawnSync(NODE_EXECUTABLE, ['--preserve-symlinks-main', WRAPPER, 'secrets', bad], {
      env: { ...env, DASHBOARD_ACCESS_OWNER: 'secret-looking-value' },
      encoding: 'utf8',
    });
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stderr.trim(), 'Invalid or missing deploy setting: DASHBOARD_ACCESS_OWNER');
    assert.ok(!existsSync(bad));

    const printed = [result, written, again, invalid].map(({ stdout, stderr }) => stdout + stderr).join('\n');
    for (const value of Object.values(environment()).filter(Boolean))
      assert.ok(!printed.includes(value), 'printed a value');
    assert.ok(!printed.includes('secret-looking-value'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(run(['nonsense'], environment()), 2);
});
