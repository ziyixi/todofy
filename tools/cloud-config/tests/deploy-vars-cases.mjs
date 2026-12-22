// The cases every app's deploy wrapper test (<app>/deploy/test/deploy-vars.test.mjs) checks the same way: the input
// marker, the build commit, the owner's secrets file, the committed-resource guard, the commands it refuses and its
// command line end to end. Each app's test calls the cases its wrapper needs with its own inputs, and keeps what is its
// own (its switches, its further secrets); its check still proves its own wrapper. The shared core is
// ../worker-deploy.mjs, proved by worker-deploy.test.mjs. Synthetic values only; the command line runs a stub instead
// of wrangler.
//
// `app` is the wrapper and the test's own place: {wrapper, url, owner, environment}:
// - wrapper: the namespace of the app's deploy/deploy-vars.mjs (CONFIG, INJECTED, refusal, ...);
// - url: the test's import.meta.url (deploy/test/), from which the wrapper file and the Worker's directory resolve;
// - owner: the input holding the owner's address (<APP>_ACCESS_OWNER; its aliases are <owner>_ALIASES), or for a Worker
//   without a login of its own the one its `secrets` mode reads (its <APP>_WORKER_SECRETS map);
// - environment(): synthetic values of every input the wrapper reads, the owner's among them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

// CLI children keep their minimal environment and use the pinned interpreter directly.
const NODE_EXECUTABLE = process.env.JS_BINARY__NODE_BINARY ?? process.execPath;
const DEPLOY = ['npx', '--no-install', 'wrangler', 'deploy'];
const SETTING = (name) => `Invalid or missing deploy setting: ${name}`;
// A well-formed value of each guarded identifier (worker-deploy.mjs IDENTIFIERS), and its all-zeros placeholder.
const IDENTIFIERS = {
  database_id: { real: 'a1b2c3d4-0000-4000-8000-00000000aaaa', zeros: '00000000-0000-0000-0000-000000000000' },
  ACCESS_AUDIENCE: { real: 'a'.repeat(64), zeros: '0'.repeat(64) },
};

const paths = ({ url }) => ({
  wrapper: fileURLToPath(new URL('../deploy-vars.mjs', url)),
  worker: fileURLToPath(new URL('../../worker/', url)),
});

/** The environment with `name` set to `value`, or without it when `value` is undefined. */
function withInput(env, name, value) {
  return Object.fromEntries(
    Object.entries({ ...env, [name]: value }).filter(([key]) => key !== name || value !== undefined),
  );
}

/** The deploy-vars-inputs marker lists the injected inputs (exec) and `secrets`, the personal ones if any, in order. */
export function markerCase(app, secrets = [app.owner, `${app.owner}_ALIASES`]) {
  test('the marker lists every input of each mode', () => {
    const marked = {};
    const text = readFileSync(paths(app).wrapper, 'utf8');
    for (const [, mode, names] of text.matchAll(/^\/\/ deploy-vars-inputs (\w+): (.+)$/gm)) {
      marked[mode] = [...(marked[mode] ?? []), ...names.trim().split(/\s+/)];
    }
    const exec = app.wrapper.INJECTED.map(({ from }) => from);
    assert.deepEqual(marked, secrets.length === 0 ? { exec } : { exec, secrets });
  });
}

/** `vars`: what the environment injects, in flag order; the build is the 40-hex commit (a repair's source first). */
export function buildCase(app, vars) {
  const { injectedVars, wranglerArgs } = app.wrapper;
  test('the injected values become --var flags in order, and the build must be the 40-hex commit', () => {
    assert.deepEqual(injectedVars(app.environment()), vars);
    assert.deepEqual(
      wranglerArgs(app.environment()),
      Object.entries(vars).flatMap(([name, value]) => ['--var', `${name}:${value}`]),
    );
    const repair = { ...app.environment(), BUILD_SOURCE_SHA: 'e'.repeat(40) };
    assert.equal(injectedVars(repair).BUILD_SHA, 'e'.repeat(40));
    for (const value of ['main', 'c'.repeat(39), 'C'.repeat(40), '', undefined]) {
      const env = withInput(app.environment(), 'GITHUB_SHA', value);
      assert.throws(() => injectedVars(env), /deploy setting: GITHUB_SHA$/, JSON.stringify(value));
    }
  });
}

/** The secrets file: the owner and aliases (and `others`, the app's further secrets); bad owner inputs refused by name. */
export function ownerSecretsCase(app, others = {}) {
  const { SettingError, generateSecrets } = app.wrapper;
  const aliases = `${app.owner}_ALIASES`;
  const env = () => ({
    ...app.environment(),
    [app.owner]: 'owner@example.org',
    [aliases]: 'alias@example.org, second@example.net',
  });
  test('the secrets file holds the owner and aliases; invalid values are refused by name', () => {
    assert.deepEqual(generateSecrets(env()), {
      ACCESS_OWNER: 'owner@example.org',
      ACCESS_OWNER_ALIASES: 'alias@example.org,second@example.net',
      ...others,
    });
    // An emptied alias list replaces the previous secret with a single space.
    assert.equal(generateSecrets({ ...env(), [aliases]: '' }).ACCESS_OWNER_ALIASES, ' ');
    for (const [name, value] of [
      [app.owner, undefined],
      [app.owner, 'not-an-email'],
      [app.owner, 'ówner@example.org'],
      [app.owner, '\u212Aate@example.org'],
      [app.owner, ' owner@example.org'],
      [aliases, undefined],
      [aliases, 'alias@example.org\ninjected'],
      [aliases, 'alias@example.org,\u212Aim@example.net'],
      [aliases, 'a@example.org,a@example.org'],
      [aliases, Array.from({ length: 9 }, (_, i) => `a${i}@example.org`).join(',')],
      [aliases, Array.from({ length: 8 }, (_, i) => `${'x'.repeat(300)}${i}@example.org`).join(',')],
    ]) {
      assert.throws(
        () => generateSecrets(withInput(env(), name, value)),
        (error) => error instanceof SettingError && error.message === SETTING(name),
        `${name} ${JSON.stringify(value)}`,
      );
    }
  });
}

/** The committed config with each of `keys` set to `value(key)` (a commented line never counts). */
function setIdentifiers(text, keys, value) {
  return keys.reduce((config, key) => {
    const line = new RegExp(`^${key} = "[^"]+"$`, 'm');
    assert.match(config, line, `the committed config holds ${key}`);
    return config.replace(line, `${key} = "${value(key)}"`);
  }, text);
}

/** `guard`: the wrapper's {identifier: 'zeros' | 'required'}: what a real deploy needs; a dry run always runs. */
export function guardCase(app, guard) {
  const { CONFIG, placeholderIn, refusal } = app.wrapper;
  const keys = Object.keys(guard);
  test(`a real deploy needs the real ${keys.join(' and ')}; a placeholder refuses it, a dry run always runs`, () => {
    const committed = readFileSync(CONFIG, 'utf8');
    const ready = setIdentifiers(committed, keys, (key) => IDENTIFIERS[key].real);
    const { worker } = paths(app);
    const real = [...DEPLOY, '--config', '../wrangler.toml', '--secrets-file', '/tmp/s.json'];
    const dryRun = [...DEPLOY, '--dry-run', '--config', '../wrangler.toml', '--outdir', '/tmp/x'];
    assert.equal(placeholderIn(ready), null);
    assert.equal(
      refusal(real, worker, () => ready),
      null,
    );
    assert.equal(
      refusal(dryRun, worker, () => ready),
      null,
    );
    for (const [key, rule] of Object.entries(guard)) {
      const { real: value, zeros } = IDENTIFIERS[key];
      const reason = new RegExp(
        rule === 'zeros' ? `^${key} in the committed config is the all-zeros` : `^${key} is missing`,
      );
      // A revert to the placeholder (or, where the identifier is required, no line or only a commented one).
      const unready = [setIdentifiers(ready, [key], () => zeros)];
      const absent = ready.replace(new RegExp(`^${key} = "[^"]+"\\n`, 'm'), '');
      if (rule === 'zeros') {
        assert.equal(placeholderIn(absent), null, key);
        assert.equal(placeholderIn(`# ${key} = "${zeros}"\n`), null, key);
      } else unready.push(absent, `${absent}# ${key} = "${value}"\n`);
      for (const text of unready) {
        assert.equal(placeholderIn(text), key);
        assert.match(
          refusal(real, worker, () => text),
          reason,
          key,
        );
        assert.equal(
          refusal(dryRun, worker, () => text),
          null,
          key,
        );
      }
    }
  });
}

/** Only a deploy of the app's own committed config (its resources real) runs: no --env, --keep-vars or own --var. */
export function commandCase(app) {
  const { refusal } = app.wrapper;
  test('only a deploy of the committed config, without --env, --keep-vars or its own --var, may run', () => {
    const { worker } = paths(app);
    const config = ['--config', '../wrangler.toml'];
    assert.equal(refusal([...DEPLOY, ...config, '--secrets-file', '/tmp/s.json'], worker), null);
    assert.equal(refusal([...DEPLOY, '--dry-run', '--config=../wrangler.toml'], worker), null);
    for (const argv of [
      [],
      DEPLOY,
      [...DEPLOY, '--dry-run', '--config', 'wrangler.toml'],
      [...DEPLOY, '--dry-run', '--config', '../wrangler.test.toml'],
      [...DEPLOY, '--dry-run', '--config', '../../another-app/wrangler.toml'],
      [...DEPLOY, ...config, '--env', 'production'],
      [...DEPLOY, ...config, '-e', 'x'],
      [...DEPLOY, ...config, '--keep-vars'],
      [...DEPLOY, ...config, '--var', 'BUILD_SHA:x'],
      ['npx', 'wrangler', 'versions', 'deploy', ...config, '--env=x'],
      ['npx', 'wrangler', 'secret', 'put', 'X', ...config],
      ['npx', 'wrangler', 'd1', 'migrations', 'apply', 'DB', ...config],
    ])
      assert.notEqual(refusal(argv, worker), null, argv.join(' '));
  });
}

/** Runs the wrapper as CI does, from `cwd`, with `env`. */
function wrapper(app, args, options) {
  return spawnSync(NODE_EXECUTABLE, ['--preserve-symlinks-main', paths(app).wrapper, ...args], {
    encoding: 'utf8',
    ...options,
  });
}

/**
 * The command line end to end: `exec` runs the deploy (or dry run) unchanged plus the --var flags, a refused one never
 * runs; `secrets` writes 0600 and never overwrites; a bad input is named, never printed.
 */
export function execCase(app) {
  const { CONFIG, generateSecrets, placeholderIn, run, wranglerArgs } = app.wrapper;
  test('exec runs the command unchanged plus the --var flags; secrets writes 0600 and never overwrites; nothing is printed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deploy-vars-'));
    try {
      const out = join(dir, 'argv.json');
      const stub = join(dir, 'stub.mjs');
      writeFileSync(
        stub,
        `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)))\n`,
      );
      const { worker } = paths(app);
      const config = relative(worker, CONFIG);
      const env = { PATH: process.env.PATH, ...app.environment() };
      const exec = (...args) =>
        wrapper(app, ['exec', '--', NODE_EXECUTABLE, stub, 'deploy', ...args], { cwd: worker, env });
      const ran = () => JSON.parse(readFileSync(out, 'utf8'));

      const dryRun = exec('--dry-run', '--config', config);
      assert.equal(dryRun.status, 0, dryRun.stderr);
      assert.deepEqual(ran(), ['deploy', '--dry-run', '--config', config, ...wranglerArgs(app.environment())]);
      // A real deploy runs the stub (in place of wrangler) with the committed resources, and is refused before it
      // would run while a guarded identifier is a placeholder.
      rmSync(out);
      const deployed = exec('--config', config);
      // A wrapper without a guard exports no placeholderIn: its real deploy always runs.
      if (placeholderIn === undefined || placeholderIn(readFileSync(CONFIG, 'utf8')) === null) {
        assert.equal(deployed.status, 0, deployed.stderr);
        assert.deepEqual(ran(), ['deploy', '--config', config, ...wranglerArgs(app.environment())]);
        rmSync(out);
      } else assert.equal(deployed.status, 2);
      const refused = exec('--config', config, '--keep-vars');
      assert.equal(refused.status, 2);
      assert.ok(!existsSync(out));

      const secrets = join(dir, 'secrets.json');
      const written = wrapper(app, ['secrets', secrets], { env });
      assert.equal(written.status, 0, written.stderr);
      assert.equal(statSync(secrets).mode & 0o777, 0o600);
      assert.deepEqual(JSON.parse(readFileSync(secrets, 'utf8')), generateSecrets(app.environment()));
      const again = wrapper(app, ['secrets', secrets], { env });
      assert.equal(again.status, 1);
      assert.match(again.stderr, /already exists/);
      const bad = join(dir, 'bad.json');
      const invalid = wrapper(app, ['secrets', bad], { env: { ...env, [app.owner]: 'secret-looking-value' } });
      assert.equal(invalid.status, 1);
      assert.equal(invalid.stderr.trim(), SETTING(app.owner));
      assert.ok(!existsSync(bad));

      const printed = [dryRun, deployed, refused, written, again, invalid]
        .map(({ stdout, stderr }) => stdout + stderr)
        .join('\n');
      for (const value of Object.values(app.environment()).filter(Boolean))
        assert.ok(!printed.includes(value), 'printed a value');
      assert.ok(!printed.includes('secret-looking-value'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(run(['nonsense'], app.environment()), 2);
  });
}

/**
 * The secrets only the owner puts from their own machine (the wrapper's ownerOnly): never in the secrets file, refused
 * in the app's Worker secrets map; the public secrets spec `spec` (tools/cloud-config/secrets/<worker>.json, which
 * names the map) leaves them out and the app's `manifest` (app.toml) declares them owner-machine only. Both are URLs
 * from the test's own place; `sample` is a value of the secrets' shape.
 */
export function ownerOnlyCases(app, { sample, spec, manifest }) {
  const { OWNER_ONLY_SECRETS, SettingError, generateSecrets } = app.wrapper;
  const { github_secret: map, required, optional } = JSON.parse(readFileSync(spec, 'utf8'));
  test(`the owner-machine secrets never enter a secrets file: a ${map} map that names one is refused`, () => {
    assert.ok(OWNER_ONLY_SECRETS.length > 0);
    const secrets = generateSecrets(app.environment());
    for (const name of OWNER_ONLY_SECRETS) assert.ok(!Object.hasOwn(secrets, name), name);
    for (const name of OWNER_ONLY_SECRETS) {
      const named = { CSRF_SIGNING_KEY: 'd'.repeat(64), ACCESS_OWNER: 'owner@example.org', [name]: sample };
      assert.throws(
        () => generateSecrets({ ...app.environment(), [map]: JSON.stringify(named) }),
        (error) => error instanceof SettingError && error.setting === map,
        name,
      );
    }
    // A complete map without them is accepted (a cold bootstrap's), the personal inputs taking precedence.
    const complete = JSON.stringify({ CSRF_SIGNING_KEY: 'e'.repeat(64), ACCESS_OWNER: 'other@example.org' });
    const generated = generateSecrets({ ...app.environment(), [map]: complete });
    assert.equal(Object.hasOwn(generated, 'CSRF_SIGNING_KEY'), false);
    assert.equal(generated.ACCESS_OWNER, app.environment()[app.owner]);
  });

  test('the public GitHub secrets spec leaves them out; app.toml declares them owner-machine only', () => {
    for (const name of OWNER_ONLY_SECRETS) assert.ok(![...required, ...optional].includes(name), name);
    const lines = readFileSync(manifest, 'utf8').split('\n');
    const field = (name) => lines.find((line) => line.startsWith(`${name} = `))?.slice(`${name} = `.length);
    assert.deepEqual(JSON.parse(field('owner_machine_secrets') ?? '[]').sort(), [...OWNER_ONLY_SECRETS].sort());
    for (const name of ['personal_secrets', 'manual_secrets', 'optional_secrets']) {
      for (const secret of OWNER_ONLY_SECRETS) assert.ok(!(field(name) ?? '').includes(secret), `${name} ${secret}`);
    }
  });
}
