/**
 * The deploy-vars core of the standard Workers. An app's deploy/deploy-vars.mjs built on it declares only what differs
 * (its inputs, switches and committed-resource guard) and re-exports what workerDeploy returns, so ci.yml, the app's
 * tests and .github/scripts/drift_desired.py keep importing and running the app's own wrapper. Deploy tooling only: no
 * Worker imports it. Every JavaScript wrapper uses it (Todofy's is Python), so the refusals below (--env, --keep-vars,
 * the caller's own --var, another config) are written once.
 *
 * A wrapper adds at deploy time the values never committed to the app's wrangler.toml:
 * - with `wrangler deploy --var NAME:value` (a plain_text var, exactly like a [vars] entry): the commit (BUILD_SHA), for
 *   an app whose UI is stamped with it the code tree (BUILD_TREE), and any GitHub-variable switch;
 * - with `--secrets-file` (Worker secrets, hidden in wrangler's output): the owner's addresses and any other personal
 *   input, over the app's optional <APP>_WORKER_SECRETS map (worker-secrets.mjs).
 *
 * Wrangler silently DELETES a var that a deploy does not send (no config has keep_vars), so a wrapper refuses to run
 * unless every value is present and valid. Messages name the setting, never a value.
 *
 *   node deploy/deploy-vars.mjs check
 *   node ../deploy/deploy-vars.mjs secrets "$RUNNER_TEMP/<app>-secrets.json"         (from worker/)
 *   node ../deploy/deploy-vars.mjs exec -- npx --no-install wrangler deploy [--dry-run] \
 *     --config ../wrangler.toml --secrets-file "$RUNNER_TEMP/<app>-secrets.json"     (from worker/)
 */
import { maskSecretValues, mergeWorkerSecrets, validWorkerSecrets, workerSecretSpec } from './worker-secrets.mjs';
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Access owner and aliases: printable ASCII only, as packages/edge-auth requires (SPEC.md #36).
const ACCESS_EMAIL = /^(?=[\x21-\x7e]+$)[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_ALIASES = 8;
const MAX_LIST_CHARS = 2048;
// --secrets-file only adds or replaces secrets: a value to empty is uploaded as one space (read as unset), not left out.
const CLEARED = ' ';

// The committed identifiers a deploy can be gated on: the shape of a real value, and the all-zeros placeholder.
const IDENTIFIERS = {
  database_id: { real: '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', zeros: '0{8}-0{4}-0{4}-0{4}-0{12}' },
  ACCESS_AUDIENCE: { real: '[0-9a-f]{64}', zeros: '0{64}' },
};
// A further Access connection's audience, <NAME>_ACCESS_AUDIENCE (tools/cloud-config/cloud_profile.py connection_vars),
// has the shape of ACCESS_AUDIENCE; it stays empty until the Infra apply that creates its application records it.
const CONNECTION_AUDIENCE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_ACCESS_AUDIENCE$/;
const identifier = (key) =>
  Object.hasOwn(IDENTIFIERS, key)
    ? IDENTIFIERS[key]
    : CONNECTION_AUDIENCE.test(key)
      ? IDENTIFIERS.ACCESS_AUDIENCE
      : undefined;
// How an identifier gates a deploy (comment lines never count):
// - 'zeros': its all-zeros placeholder refuses a real deploy (a guard against a revert to the pre-resource config);
// - 'required': a real deploy also needs it committed and well formed (absent until "Infra apply" creates the resource);
// - 'strict': as 'required', and a committed value that is malformed or all zeros refuses the dry run too, which runs
//   only while the identifier is absent.
// A dry run (CI's bundle check) otherwise needs no real resource and is allowed.
const RULES = ['zeros', 'required', 'strict'];

export class SettingError extends Error {
  constructor(name) {
    super(`Invalid or missing deploy setting: ${name}`);
    this.setting = name;
  }
}

/** The commit, injected by every wrapper; a repair's BUILD_SOURCE_SHA, when set, is used in place of GITHUB_SHA. */
export const BUILD_SHA = { name: 'BUILD_SHA', from: 'GITHUB_SHA', kind: 'build', pattern: /^[0-9a-f]{40}$/ };
/**
 * The selected source's code tree (`git rev-parse HEAD^{tree}`), which worker-release.yml exports as BUILD_SOURCE_TREE.
 * Release archives are stamped with it (tools/cloud-release/artifact.py), so an app that compares its UI's build with
 * its Worker's answers the tree: one archive serves every commit of that tree.
 */
export const BUILD_TREE = { name: 'BUILD_TREE', from: 'BUILD_SOURCE_TREE', kind: 'build', pattern: /^[0-9a-f]{40}$/ };

function checked(env, name, pattern) {
  const value = env[name];
  if (
    typeof value !== 'string' ||
    !pattern.test(value) ||
    (['GITHUB_SHA', 'BUILD_SOURCE_SHA'].includes(name) && value.length !== 40)
  )
    throw new SettingError(name);
  return value;
}

function aliases(env, name, optional) {
  if (optional && env[name] === undefined) return [];
  if (typeof env[name] !== 'string') throw new SettingError(name);
  const items = env[name]
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (
    items.length > MAX_ALIASES ||
    new Set(items).size !== items.length ||
    items.join(',').length > MAX_LIST_CHARS ||
    !items.every((item) => ACCESS_EMAIL.test(item))
  )
    throw new SettingError(name);
  return items;
}

/** Whether a secrets file's alias list is as `aliases` writes it: normalized, within the bounds, no duplicate. */
function validAliases(value) {
  const items = value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return (
    value === items.join(',') &&
    items.length <= MAX_ALIASES &&
    new Set(items).size === items.length &&
    value.length <= MAX_LIST_CHARS &&
    items.every((item) => ACCESS_EMAIL.test(item))
  );
}

const uncommented = (text) =>
  text
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
const assignment = (key, value) => new RegExp(`^\\s*${key}\\s*=${value === undefined ? '' : `\\s*"${value}"`}`, 'm');

const given = (env, from) => typeof env[from] === 'string' && env[from] !== '';
/** The `secrets` rows' values: required rows always, optional rows (and their group) only when set. */
function personal(secrets, env) {
  const found = {};
  for (const row of secrets) {
    const rows = row.group === undefined ? [row] : secrets.filter(({ group }) => group === row.group);
    if ((row.optional || row.clear) && !rows.some(({ from }) => given(env, from))) {
      if (row.clear) found[row.name] = CLEARED;
      continue;
    }
    found[row.name] = checked(env, row.from, row.pattern);
  }
  return found;
}

/** Worker secrets for `wrangler deploy --secrets-file`, from the deploy's options `o`. */
function deploySecrets(o, env) {
  const { worker, owner, map } = o;
  let merged;
  if (owner === false) {
    merged = mergeWorkerSecrets(worker, env, personal(o.secrets, env), SettingError);
  } else if (owner === null) {
    if (!env[map]) throw new SettingError(map);
    const complete = mergeWorkerSecrets(worker, env, {}, SettingError);
    checked(complete, 'ACCESS_OWNER', ACCESS_EMAIL);
    merged = { ...complete, ACCESS_OWNER_ALIASES: aliases(complete, 'ACCESS_OWNER_ALIASES', true).join(',') || ' ' };
  } else {
    const list = aliases(env, `${owner}_ALIASES`, false);
    merged = mergeWorkerSecrets(
      worker,
      env,
      {
        ACCESS_OWNER: checked(env, owner, ACCESS_EMAIL),
        // --secrets-file only adds or replaces secrets: an emptied list is uploaded as one space (read as no
        // aliases) rather than left out, which would keep the previous aliases working.
        ACCESS_OWNER_ALIASES: list.join(',') || ' ',
        ...personal(o.secrets, env),
      },
      SettingError,
    );
  }
  if (o.ownerOnly.some((name) => Object.hasOwn(merged, name))) throw new SettingError(map);
  for (const { name, from, pattern, derive, clear } of o.derived) {
    if (Object.hasOwn(merged, name)) throw new SettingError(map);
    merged[name] = clear && !given(env, from) ? CLEARED : derive(checked(env, from, pattern));
  }
  if (o.fits && !Object.values(merged).every(o.fits)) throw new SettingError(map);
  return merged;
}

/**
 * Why the --secrets-file at `path` would drop or break a personal binding, or null: it must be a JSON object holding
 * the owner values and every required `secrets` row, each valid, and only bindings the manifest declares.
 */
function secretsFileProblemOf({ worker, secrets }, path) {
  let content;
  try {
    content = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return 'the --secrets-file is missing or not JSON';
  }
  if (!content || typeof content !== 'object' || Array.isArray(content))
    return 'the --secrets-file is not a JSON object';
  const rows = [
    { name: 'ACCESS_OWNER', valid: (value) => ACCESS_EMAIL.test(value) },
    { name: 'ACCESS_OWNER_ALIASES', valid: (value) => value === ' ' || validAliases(value) },
    ...secrets
      .filter(({ optional, clear }) => !optional && !clear)
      .map(({ name, pattern }) => ({ name, valid: (value) => pattern.test(value) })),
  ];
  const names = rows.map(({ name }) => name);
  if (!names.every((name) => Object.hasOwn(content, name)) || !validWorkerSecrets(worker, content, false)) {
    return `the --secrets-file must hold ${names.join(', ')} and only declared bindings`;
  }
  const invalid = rows.find(({ name, valid }) => typeof content[name] !== 'string' || !valid(content[name]));
  return invalid ? `${invalid.name} in the --secrets-file is invalid` : null;
}

/** The command line's work, through the deploy's functions `d` and its options `o`. */
function runDeploy(d, o, argv, env) {
  const [command, ...rest] = argv;
  if (command === 'check' && rest.length === 0) {
    d.injectedVars(env);
    d.generateSecrets(env);
    console.log('Deploy values are valid (not printed).');
    return 0;
  }
  if (command === 'secrets' && rest.length === 1) {
    d.writeSecrets(rest[0], env);
    console.log(`Wrote the secrets file${o.written.length ? `: ${o.written.join(', ')}` : ''} (values not printed).`);
    for (const line of o.notes(env)) console.log(line);
    return 0;
  }
  if (command === 'exec' && rest[0] === '--') {
    const child = rest.slice(1);
    const reason = d.refusal(child);
    if (reason) {
      console.error(`Refused: ${reason}.`);
      return 2;
    }
    const extra = d.wranglerArgs(env);
    console.log(`Adding --var for ${o.injected.map(({ name }) => name).join(', ')} (values not printed).`);
    const result = spawnSync(child[0], [...child.slice(1), ...extra], { stdio: 'inherit', env });
    if (result.error) {
      console.error(`Could not start ${child[0]}.`);
      return 1;
    }
    return result.status ?? 1;
  }
  console.error('Usage: deploy-vars.mjs check | secrets <path> | exec -- <wrangler deploy command…>');
  return 2;
}

/**
 * The --config and --secrets-file values of a wrangler command line, or the problem with a flag this wrapper refuses.
 */
function scanArgv(argv) {
  let config = null;
  const files = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--env' || arg === '-e' || arg.startsWith('--env=') || /^-e./.test(arg))
      return { problem: '--env is not allowed: the top level is production' };
    if (arg === '--keep-vars' || arg.startsWith('--keep-vars='))
      return { problem: '--keep-vars is not allowed: the config is the source of truth' };
    if (arg === '--var' || arg.startsWith('--var=')) return { problem: '--var is added by this wrapper only' };
    if (arg === '--config' || arg === '-c') config = argv[index + 1] ?? '';
    else if (arg.startsWith('--config=')) config = arg.slice('--config='.length);
    else if (arg === '--secrets-file') files.push(argv[index + 1] ?? '');
    else if (arg.startsWith('--secrets-file=')) files.push(arg.slice('--secrets-file='.length));
  }
  return { problem: null, config, files };
}

/** Whether `path` is the committed config itself (after links), false when it does not resolve. */
function namesConfig(path, CONFIG) {
  let target;
  try {
    target = realpathSync(path);
  } catch {
    return false;
  }
  return target === realpathSync(CONFIG);
}

function guardRefusal(key, rule) {
  return rule === 'zeros'
    ? `${key} in the committed config is the all-zeros placeholder (a real deploy needs the real resource)`
    : `${key} is missing from the committed config, malformed or all zeros (a deploy needs the real resource)`;
}

/**
 * The wrapper of the app whose deploy/deploy-vars.mjs is `url` (its import.meta.url; the committed config is the
 * wrangler.toml beside deploy/):
 * - worker: its manifest, secrets/<worker>.json (the <APP>_WORKER_SECRETS map and the bindings it may hold), which
 *   the app's deploy library depends on (//tools/cloud-config/secrets:<worker>);
 * - injected: the --var rows in flag order, BUILD_SHA (and any BUILD_TREE) among them: {name, from, kind, pattern}, or
 *   {name, from, kind, read} whose `read(value, now)` returns the value to send (or throws SettingError), for a value
 *   that depends on the deploy's time;
 * - owner: the input holding the owner's address, whose aliases are `<owner>_ALIASES`; null when the owner and the
 *   optional aliases come from the app's own map, which is then required; false for a Worker without an owner login,
 *   whose secrets are the map's and the `secrets` rows';
 * - secrets: every other personal input, a {name, from, pattern} row like the injected ones. An `optional` row is sent
 *   only when its input is set (absent or empty sends nothing, so a value the map or an earlier deploy put stays); the
 *   optional rows of one `group` are sent all or none: when any is set, each must be valid. A `clear` row (a rotation's
 *   previous key) is optional too, but while its input is absent or empty it is sent as CLEARED, so the value an
 *   earlier deploy put stops working at the next deploy;
 * - derived: Worker secrets computed from a checked input by the row's `derive(value)` (a one-way derivation, so the
 *   Worker never holds the input itself), {name, from, pattern, derive}; they are written beside the map's bindings
 *   and never come from a map, so a Worker that borrows its identity (identity_from) may have them too. A `clear`
 *   derived row is sent as CLEARED while its input is absent or empty;
 * - ownerOnly: secrets the owner puts from their own machine, never by a deploy: a map that names one is refused;
 * - guard: {identifier: rule} (IDENTIFIERS, RULES), checked in this order;
 * - secretsFile: whether `exec` needs exactly one --secrets-file that holds the owner values and every required
 *   `secrets` row, valid, and only bindings the manifest declares (a deploy without it would drop them);
 * - fits: a check every value of the secrets file must pass (a bound the upload would otherwise refuse), or null;
 * - notes: (env) => lines `secrets` prints after writing the file (warnings that do not refuse the deploy).
 */
export function workerDeploy(
  url,
  {
    worker,
    injected,
    owner,
    secrets = [],
    derived = [],
    ownerOnly = [],
    guard = {},
    secretsFile = false,
    fits = null,
    notes = () => [],
  },
) {
  const CONFIG = fileURLToPath(new URL('../wrangler.toml', url));
  const map = workerSecretSpec(worker).github_secret;
  if (owner === undefined) throw new Error('workerDeploy needs owner: an input name, null or false');
  if (secretsFile && typeof owner !== 'string') throw new Error('secretsFile needs an owner input');
  for (const [key, rule] of Object.entries(guard)) {
    if (identifier(key) === undefined || !RULES.includes(rule)) throw new Error(`Unknown deploy guard: ${key} ${rule}`);
  }
  // The names `secrets` reports: the owner values and the rows always written (an optional row may be left out).
  const written = [
    ...(owner === false ? [] : ['ACCESS_OWNER', 'ACCESS_OWNER_ALIASES']),
    ...secrets.filter(({ optional, clear }) => clear || !optional).map(({ name }) => name),
    ...derived.map(({ name }) => name),
  ];
  const o = { worker, injected, owner, secrets, derived, ownerOnly, fits, notes, map, written };
  const generateSecrets = (env) => deploySecrets(o, env);
  const secretsFileProblem = (path) => secretsFileProblemOf(o, path);
  const run = (argv, env = process.env) =>
    runDeploy({ injectedVars, generateSecrets, writeSecrets, refusal, wranglerArgs }, o, argv, env);

  /** {NAME: value} for every injected var, at `now` (a `read` row's value may depend on it). */
  function injectedVars(env, now = Date.now()) {
    return Object.fromEntries(
      injected.map(({ name, from, pattern, read }) => {
        if (read) return [name, read(env[from], now)];
        const source = from === 'GITHUB_SHA' && env.BUILD_SOURCE_SHA ? 'BUILD_SOURCE_SHA' : from;
        return [name, checked(env, source, pattern)];
      }),
    );
  }

  /** The flags appended to the wrangler command: --var NAME:value (wrangler splits at the first colon). */
  function wranglerArgs(env, now = Date.now()) {
    return Object.entries(injectedVars(env, now)).flatMap(([name, value]) => ['--var', `${name}:${value}`]);
  }

  /** Which guarded identifier the committed config does not hold for real yet, or null (a text scan of the TOML). */
  function placeholderIn(text) {
    const lines = uncommented(text);
    return Object.keys(guard).find((key) => unready(key, lines)) ?? null;
  }

  function unready(key, lines) {
    const { real, zeros } = identifier(key);
    return assignment(key, zeros).test(lines) || (guard[key] !== 'zeros' && !assignment(key, real).test(lines));
  }

  /** Writes the secrets file owner-only, never over an existing file; on a runner, masks each value first. */
  function writeSecrets(path, env) {
    const values = generateSecrets(env);
    maskSecretValues(Object.values(values), env);
    writeFileSync(path, JSON.stringify(values, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  }

  /**
   * Why `argv` must not run through this wrapper, or null. `cwd` resolves a relative --config; `readConfig` returns the
   * committed config's text (the tests pass other texts to prove the guard).
   */
  function refusal(argv, cwd = process.cwd(), readConfig = () => readFileSync(CONFIG, 'utf8')) {
    if (argv.length === 0) return 'no command given';
    const scan = scanArgv(argv);
    if (scan.problem) return scan.problem;
    const { config, files } = scan;
    if (!argv.includes('deploy')) return 'only a deploy (or a --dry-run deploy) runs through this wrapper';
    if (!config) return `--config must name ${CONFIG}`;
    if (!namesConfig(resolve(cwd, config), CONFIG)) return `--config must name ${CONFIG}`;
    const lines = uncommented(readConfig());
    const dryRun = argv.includes('--dry-run');
    const blocked = Object.keys(guard).find(
      (key) => unready(key, lines) && (!dryRun || (guard[key] === 'strict' && assignment(key).test(lines))),
    );
    if (blocked) return guardRefusal(blocked, guard[blocked]);
    if (!secretsFile) return null;
    if (files.length !== 1 || !files[0]) return 'exactly one --secrets-file (written by `secrets`) is required';
    return secretsFileProblem(resolve(cwd, files[0]));
  }

  /** Runs the command line when the wrapper is the script node started, not when a test or drift_desired.py imports it. */
  function main() {
    if (!process.argv[1] || url !== pathToFileURL(process.argv[1]).href) return;
    try {
      process.exitCode = run(process.argv.slice(2));
    } catch (error) {
      console.error(
        error instanceof SettingError
          ? error.message
          : error?.code === 'EEXIST'
            ? 'The secrets file already exists; nothing was overwritten.'
            : 'Unable to prepare the deploy values.',
      );
      process.exitCode = 1;
    }
  }

  const deploy = {
    CONFIG,
    INJECTED: injected,
    OWNER_ONLY_SECRETS: ownerOnly,
    SettingError,
    injectedVars,
    wranglerArgs,
    generateSecrets,
    placeholderIn,
    writeSecrets,
    secretsFileProblem,
    refusal,
    run,
    main,
  };
  return deploy;
}
