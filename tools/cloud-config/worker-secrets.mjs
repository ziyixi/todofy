/** Deploy-time secret assembly; runtime apps never import this tool. */
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// A Worker's name, as cloud_profile.py requires it of a borrowed identity's source: it names a file, so it never
// holds a path separator or a dot.
const WORKER_NAME = /^[a-z][a-z0-9-]{0,63}$/;
const specs = new Map();
// Retired secrets older maps may still hold, by the Worker whose map it is: dropped before the map is checked, never
// uploaded. The core's are the provider key and what it needed to file tasks; the website relay's are the Notion inputs
// it no longer reads; Home's are its credentials for the retired operations channel to the VPS.
const RETIRED = {
  home: ['PLATFORM_OPS_ACCESS_CLIENT_ID', 'PLATFORM_OPS_ACCESS_CLIENT_SECRET', 'PLATFORM_OPS_TOKEN'],
  'todofy-core': [
    'GEMINI_API_KEY',
    'TODOIST_API_KEY',
    'TODOIST_DEFAULT_PROJECT_ID',
    'TODOIST_OPS_PROJECT_ID',
    'TODOIST_REVIEW_PROJECT_ID',
  ],
  'ziyixi-notion-publish': ['NOTION_TOKEN', 'NOTION_DATA_SOURCE_ID', 'NOTION_WEBHOOK_SECRET'],
};
// The keyless owner apps whose older maps may still hold the retired CSRF key.
const KEYLESS = ['home', 'links', 'watch', 'mailsort', 'recall', 'tasks', 'todofy', 'model-router'];

// The runner masks a GitHub secret only as its whole value, so the values inside a map are new strings to it. It
// matches one log line at a time: each line of a value is masked, and lines this short are not (masking "}" or a
// space would garble every later line).
const MASK_MIN_LENGTH = 4;

/**
 * On a GitHub Actions runner only (GITHUB_ACTIONS, GITHUB_RUN_ID and RUNNER_TEMP all set), ask it to mask every value
 * in all later log lines; anywhere else this prints nothing, since only the runner consumes the command.
 */
export function maskSecretValues(values, env = process.env, write = (text) => process.stdout.write(text)) {
  if (env.GITHUB_ACTIONS !== 'true' || !env.GITHUB_RUN_ID || !env.RUNNER_TEMP) return;
  const lines = new Set();
  for (const value of values) {
    for (const line of String(value ?? '').split(/\r\n|\r|\n/)) {
      if (line.trim().length >= MASK_MIN_LENGTH) lines.add(line);
    }
  }
  for (const line of lines) write(`::add-mask::${line.replaceAll('%', '%25')}\n`);
}

/** The Worker's generated manifest, ./secrets/<worker>.json (generate.py worker_secret_manifests): only its own. */
export function workerSecretSpec(worker) {
  if (typeof worker !== 'string' || !WORKER_NAME.test(worker)) throw new Error('Unknown Worker secret declaration');
  if (!specs.has(worker)) {
    let text;
    try {
      text = readFileSync(new URL(`./secrets/${worker}.json`, import.meta.url), 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') throw new Error('Unknown Worker secret declaration', { cause: error });
      throw error;
    }
    specs.set(worker, JSON.parse(text));
  }
  return specs.get(worker);
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** The GitHub secret's map as parsed, without the keys this Worker never takes from it. */
function suppliedSecrets(worker, spec, raw, SettingError) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SettingError(spec.github_secret);
  }
  const holder = spec.identity_from ?? worker;
  if (isRecord(parsed)) {
    const dropped = [
      ...(KEYLESS.includes(holder) ? ['CSRF_SIGNING_KEY'] : []),
      ...(Object.hasOwn(RETIRED, holder) ? RETIRED[holder] : []),
    ];
    parsed = Object.fromEntries(Object.entries(parsed).filter(([name]) => !dropped.includes(name)));
  }
  return spec.identity_from ? borrowedSecrets(spec, parsed, SettingError) : parsed;
}

/**
 * A borrowed owner identity (cloud_profile.py identity_from): the source's map must be a valid (possibly partial) map of
 * the source, whose declared names this Worker's manifest carries (`source`), and only the keys this Worker declares are
 * taken from it, so none of the source's other bindings (its tokens) can reach this Worker.
 */
function borrowedSecrets(spec, parsed, SettingError) {
  if (!spec.source || !validSecrets(spec.source, parsed, false)) throw new SettingError(spec.github_secret);
  return Object.fromEntries(
    [...spec.required, ...spec.optional]
      .filter((name) => Object.hasOwn(parsed, name))
      .map((name) => [name, parsed[name]]),
  );
}

/** Empty GitHub secret means legacy deployment. A supplied map must be complete after personal overlay. */
export function mergeWorkerSecrets(worker, env, personal, SettingError) {
  const spec = workerSecretSpec(worker);
  const raw = env[spec.github_secret];
  const required = env.REQUIRE_COMPLETE_WORKER_SECRETS;
  if (required !== undefined && required !== '' && required !== 'true' && required !== 'false') {
    throw new SettingError('REQUIRE_COMPLETE_WORKER_SECRETS');
  }
  if (raw === undefined || raw === '') {
    if (required === 'true' && spec.required.length + spec.optional.length > 0)
      throw new SettingError(spec.github_secret);
    return personal;
  }
  const parsed = suppliedSecrets(worker, spec, raw, SettingError);
  if (!validWorkerSecrets(worker, parsed, false)) throw new SettingError(spec.github_secret);
  const merged = { ...parsed, ...personal };
  if (!validWorkerSecrets(worker, merged, true)) throw new SettingError(spec.github_secret);
  return merged;
}

/** Reject undeclared bindings and non-string/empty values without including the value in diagnostics. */
export function validWorkerSecrets(worker, content, complete) {
  return validSecrets(workerSecretSpec(worker), content, complete);
}

function validSecrets({ required, optional }, content, complete) {
  if (!content || typeof content !== 'object' || Array.isArray(content)) return false;
  const allowed = new Set([...required, ...optional]);
  if (
    !Object.entries(content).every(
      ([name, value]) =>
        allowed.has(name) &&
        typeof value === 'string' &&
        value.length > 0 &&
        value.length <= 65536 &&
        !value.includes('\0'),
    )
  )
    return false;
  return !complete || required.every((name) => Object.hasOwn(content, name));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  class SettingError extends Error {
    constructor(name) {
      super(`Invalid or missing deploy setting: ${name}`);
    }
  }
  try {
    const [command, worker, path, ...extra] = process.argv.slice(2);
    if (command !== 'secrets' || !worker || !path || extra.length) throw new Error('usage');
    const secrets = mergeWorkerSecrets(worker, process.env, {}, SettingError);
    maskSecretValues(Object.values(secrets));
    writeFileSync(path, JSON.stringify(secrets, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    console.log('Wrote the Worker secrets file (values not printed).');
  } catch (error) {
    console.error(
      error instanceof SettingError
        ? error.message
        : error?.code === 'EEXIST'
          ? 'The secrets file already exists; nothing was overwritten.'
          : 'Unable to prepare the Worker secrets file.',
    );
    process.exitCode = 1;
  }
}
