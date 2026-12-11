// The deploy wrapper (../deploy-vars.mjs): the dashboard's rules with the links app's inputs, and no real deploy with a
// placeholder. Synthetic values only; the wrapper runs a stub instead of wrangler. (The owner rules are compared with
// the dashboard's wrapper in .github/scripts/test_wrangler_configs.py: an app reads no other app.)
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
  SettingError,
  generateSecrets,
  injectedVars,
  placeholderIn,
  refusal,
  run,
  wranglerArgs,
} from '../deploy-vars.mjs';

// CLI children keep their minimal environment and use the pinned interpreter directly.
const NODE_EXECUTABLE = process.env.JS_BINARY__NODE_BINARY ?? process.execPath;

const WRAPPER = fileURLToPath(new URL('../deploy-vars.mjs', import.meta.url));
const WORKER = fileURLToPath(new URL('../../worker/', import.meta.url));

function environment() {
  return {
    GITHUB_SHA: 'c'.repeat(40),
    LINKS_ACCESS_OWNER: 'owner@example.org',
    LINKS_ACCESS_OWNER_ALIASES: 'alias@example.org, second@example.net',
  };
}

test('the marker lists every input of each mode', () => {
  const marked = {};
  for (const [, mode, names] of readFileSync(WRAPPER, 'utf8').matchAll(/^\/\/ deploy-vars-inputs (\w+): (.+)$/gm)) {
    marked[mode] = [...(marked[mode] ?? []), ...names.trim().split(/\s+/)];
  }
  assert.deepEqual(marked, {
    exec: INJECTED.map(({ from }) => from),
    secrets: ['LINKS_ACCESS_OWNER', 'LINKS_ACCESS_OWNER_ALIASES'],
  });
});

test('the build becomes a --var flag and must be the 40-hex commit', () => {
  assert.deepEqual(injectedVars(environment()), { BUILD_SHA: 'c'.repeat(40) });
  assert.deepEqual(wranglerArgs(environment()), ['--var', `BUILD_SHA:${'c'.repeat(40)}`]);
  for (const value of ['main', 'c'.repeat(39), '', undefined]) {
    const env = { ...environment(), GITHUB_SHA: value };
    if (value === undefined) delete env.GITHUB_SHA;
    assert.throws(() => injectedVars(env), /deploy setting: GITHUB_SHA$/, JSON.stringify(value));
  }
});

test('the secrets file holds the owner and aliases; invalid values are refused by name', () => {
  assert.deepEqual(generateSecrets(environment()), {
    ACCESS_OWNER: 'owner@example.org',
    ACCESS_OWNER_ALIASES: 'alias@example.org,second@example.net',
  });
  assert.equal(generateSecrets({ ...environment(), LINKS_ACCESS_OWNER_ALIASES: '' }).ACCESS_OWNER_ALIASES, ' ');
  for (const [name, value] of [
    ['LINKS_ACCESS_OWNER', undefined],
    ['LINKS_ACCESS_OWNER', 'not-an-email'],
    ['LINKS_ACCESS_OWNER', 'ówner@example.org'],
    ['LINKS_ACCESS_OWNER_ALIASES', 'a@example.org,a@example.org'],
  ]) {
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

test('since L2 the committed config holds the real D1 id and Access AUD; a placeholder still refuses a real deploy', () => {
  const committed = readFileSync(CONFIG, 'utf8');
  assert.equal(placeholderIn(committed), null);
  assert.equal(placeholderIn('database_id = "00000000-0000-0000-0000-000000000000"\n'), 'database_id');
  assert.equal(placeholderIn(`ACCESS_AUDIENCE = "${'0'.repeat(64)}"\n`), 'ACCESS_AUDIENCE');
  assert.equal(placeholderIn('# database_id = "00000000-0000-0000-0000-000000000000"\n'), null);

  const deploy = ['npx', '--no-install', 'wrangler', 'deploy'];
  const real = [...deploy, '--config', '../wrangler.toml', '--secrets-file', '/tmp/s.json'];
  const dryRun = [...deploy, '--dry-run', '--config', '../wrangler.toml', '--outdir', '/tmp/x'];
  assert.equal(refusal(real, WORKER), null);
  assert.equal(refusal(dryRun, WORKER), null);
  // A revert to the L1 config (either placeholder back) refuses a real deploy again; the dry-run stays allowed.
  for (const [name, text] of [
    [
      'database_id',
      committed.replace(/^database_id = "[^"]+"$/m, 'database_id = "00000000-0000-0000-0000-000000000000"'),
    ],
    ['ACCESS_AUDIENCE', committed.replace(/^ACCESS_AUDIENCE = "[^"]+"$/m, `ACCESS_AUDIENCE = "${'0'.repeat(64)}"`)],
  ]) {
    assert.notEqual(text, committed, name);
    assert.match(
      refusal(real, WORKER, () => text),
      new RegExp(`^${name} .*placeholder`),
      name,
    );
    assert.equal(
      refusal(dryRun, WORKER, () => text),
      null,
      name,
    );
  }

  for (const argv of [
    [],
    deploy,
    [...deploy, '--dry-run', '--config', 'wrangler.toml'],
    [...deploy, '--dry-run', '--config', '../../dashboard/wrangler.toml'],
    [...deploy, '--config', '../wrangler.toml', '--env', 'production'],
    [...deploy, '--config', '../wrangler.toml', '--keep-vars'],
    [...deploy, '--config', '../wrangler.toml', '--var', 'BUILD_SHA:x'],
    ['npx', 'wrangler', 'd1', 'migrations', 'apply', 'DB', '--config', '../wrangler.toml'],
  ])
    assert.notEqual(refusal(argv, WORKER), null, argv.join(' '));
});

test('exec runs the deploy (or dry-run) unchanged plus the --var flag; secrets writes 0600 and never overwrites; nothing is printed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'links-deploy-vars-'));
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
      [
        '--preserve-symlinks-main',
        WRAPPER,
        'exec',
        '--',
        NODE_EXECUTABLE,
        stub,
        'deploy',
        '--dry-run',
        '--config',
        config,
      ],
      { cwd: WORKER, env, encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), [
      'deploy',
      '--dry-run',
      '--config',
      config,
      ...wranglerArgs(environment()),
    ]);
    const deployed = spawnSync(
      NODE_EXECUTABLE,
      ['--preserve-symlinks-main', WRAPPER, 'exec', '--', NODE_EXECUTABLE, stub, 'deploy', '--config', config],
      { cwd: WORKER, env, encoding: 'utf8' },
    );
    assert.equal(deployed.status, 0, deployed.stderr);
    assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), [
      'deploy',
      '--config',
      config,
      ...wranglerArgs(environment()),
    ]);
    // A refused command never reaches the stub (in place of wrangler).
    rmSync(out);
    const refused = spawnSync(
      NODE_EXECUTABLE,
      [
        '--preserve-symlinks-main',
        WRAPPER,
        'exec',
        '--',
        NODE_EXECUTABLE,
        stub,
        'deploy',
        '--config',
        config,
        '--keep-vars',
      ],
      { cwd: WORKER, env, encoding: 'utf8' },
    );
    assert.equal(refused.status, 2);
    assert.ok(!existsSync(out));

    const secrets = join(dir, 'secrets.json');
    const written = spawnSync(NODE_EXECUTABLE, ['--preserve-symlinks-main', WRAPPER, 'secrets', secrets], {
      env,
      encoding: 'utf8',
    });
    assert.equal(written.status, 0, written.stderr);
    assert.equal(statSync(secrets).mode & 0o777, 0o600);
    const again = spawnSync(NODE_EXECUTABLE, ['--preserve-symlinks-main', WRAPPER, 'secrets', secrets], {
      env,
      encoding: 'utf8',
    });
    assert.equal(again.status, 1);
    const bad = join(dir, 'bad.json');
    const invalid = spawnSync(NODE_EXECUTABLE, ['--preserve-symlinks-main', WRAPPER, 'secrets', bad], {
      env: { ...env, LINKS_ACCESS_OWNER: 'secret-looking-value' },
      encoding: 'utf8',
    });
    assert.equal(invalid.stderr.trim(), 'Invalid or missing deploy setting: LINKS_ACCESS_OWNER');
    assert.ok(!existsSync(bad));

    const printed = [result, deployed, refused, written, again, invalid]
      .map(({ stdout, stderr }) => stdout + stderr)
      .join('\n');
    for (const value of Object.values(environment())) assert.ok(!printed.includes(value), 'printed a value');
    assert.ok(!printed.includes('secret-looking-value'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(run(['nonsense'], environment()), 2);
});
