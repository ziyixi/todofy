import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { maskSecretValues, mergeWorkerSecrets, workerSecretSpec, validWorkerSecrets } from '../worker-secrets.mjs';

const NODE_EXECUTABLE = process.env.JS_BINARY__NODE_BINARY ?? process.execPath;

const applications = {
  dashboard: 'home',
  fleet: 'fleet',
  links: 'links',
  watch: 'watch',
  'mail-hero': 'mail-hero',
  'website-relay': 'ziyixi-notion-publish',
};
const privateValue = 'synthetic-private-value';
class SettingError extends Error {
  constructor(name) {
    super(`Invalid deploy field: ${name}`);
    this.setting = name;
  }
}

const merge = (worker, map, identity = {}) =>
  mergeWorkerSecrets(worker, { [workerSecretSpec(worker).github_secret]: JSON.stringify(map) }, identity, SettingError);
/** The refusal names the map's own setting and never a value from it. */
const refuses = (worker, map, note) =>
  assert.throws(
    () => merge(worker, map),
    (error) => error.setting === workerSecretSpec(worker).github_secret && !error.message.includes(privateValue),
    note,
  );
const completeMap = (worker) =>
  Object.fromEntries(workerSecretSpec(worker).required.map((name) => [name, privateValue]));
const file = (path) => fileURLToPath(new URL(path, import.meta.url));
const node = (env, ...args) =>
  spawnSync(NODE_EXECUTABLE, ['--preserve-symlinks-main', ...args], { env, encoding: 'utf8' });
const silent = (...results) => {
  for (const result of results) assert.ok(!(result.stdout + result.stderr).includes(privateValue));
};
function scratch(t) {
  const directory = mkdtempSync(join(tmpdir(), 'worker-secret-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

for (const [app, worker] of Object.entries(applications)) {
  const wrapper = await import(`../../../${app}/deploy/deploy-vars.mjs`);
  const prefix = app === 'mail-hero' ? 'MAIL_HERO' : app.toUpperCase();
  const environment = {
    GITHUB_SHA: 'a'.repeat(40),
    DASHBOARD_CANARY_ENABLED: 'false',
    MAIL_HERO_FORCE_SEND_PAUSED: 'false',
    MAIL_HERO_MAINTENANCE_MODE: 'true',
    MAIL_HERO_NATIVE_BACKUP_ENABLED: 'true',
    [`${prefix}_ACCESS_OWNER`]: 'owner@example.test',
    [`${prefix}_ACCESS_OWNER_ALIASES`]: '',
    [`${prefix}_CSRF_SIGNING_KEY`]: 'b'.repeat(64),
    [`${prefix}_CREDENTIAL_KEY`]: 'b'.repeat(64),
    FLEET_REPORT_HMAC_KEY: 'b'.repeat(64),
    DASHBOARD_CF_ANALYTICS_TOKEN: 'c'.repeat(40),
    MAIL_HERO_RECEIVE_ADDRESS: 'inbox@example.test',
  };
  test(`${worker}: a repair reports the requested source SHA and keeps the injected metadata`, () => {
    assert.equal(wrapper.injectedVars({ ...environment, BUILD_SOURCE_SHA: 'd'.repeat(40) }).BUILD_SHA, 'd'.repeat(40));
    assert.equal(wrapper.injectedVars({ ...environment, BUILD_SOURCE_SHA: '' }).BUILD_SHA, 'a'.repeat(40));
    assert.equal(wrapper.INJECTED.find(({ name }) => name === 'BUILD_SHA').from, 'GITHUB_SHA');
    for (const sha of ['main', 'D'.repeat(40), 'd'.repeat(39), 'd'.repeat(40) + '\n']) {
      assert.throws(
        () => wrapper.injectedVars({ ...environment, BUILD_SOURCE_SHA: sha }),
        (error) => error.setting === 'BUILD_SOURCE_SHA',
      );
    }
  });
  test(`${worker}: complete maps add declared bindings and preserve validated personal input`, () => {
    const spec = workerSecretSpec(worker);
    const complete = completeMap(worker);
    const before = wrapper.generateSecrets(environment);
    const after = wrapper.generateSecrets({
      ...environment,
      [spec.github_secret]: JSON.stringify(complete),
      REQUIRE_COMPLETE_WORKER_SECRETS: 'true',
    });
    for (const [name, value] of Object.entries(before)) assert.equal(after[name], value);
    for (const name of spec.required) assert.ok(after[name]);
    assert.throws(
      () => wrapper.generateSecrets({ ...environment, REQUIRE_COMPLETE_WORKER_SECRETS: 'true' }),
      (error) => error.setting === spec.github_secret,
    );
    for (const input of [
      '[1]',
      'null',
      privateValue,
      JSON.stringify({ UNKNOWN: privateValue }),
      JSON.stringify({ [spec.required[0]]: 7 }),
    ]) {
      assert.throws(
        () => wrapper.generateSecrets({ ...environment, [spec.github_secret]: input }),
        (error) => error.setting === spec.github_secret && !error.message.includes(privateValue),
      );
    }
  });
}

test('Mail Hero retains required keys while old Todofy maps lose only the retired core fields', () => {
  refuses('mail-hero', {});
  assert.deepEqual(merge('todofy-core', {}), {});
  const retired = [
    'GEMINI_API_KEY',
    'TODOIST_API_KEY',
    'TODOIST_DEFAULT_PROJECT_ID',
    'TODOIST_OPS_PROJECT_ID',
    'TODOIST_REVIEW_PROJECT_ID',
  ];
  for (const name of retired) assert.equal(validWorkerSecrets('todofy-core', { [name]: privateValue }, false), false);
  for (const value of [privateValue, 7, '']) {
    assert.deepEqual(merge('todofy-core', Object.fromEntries(retired.map((name) => [name, value]))), {});
  }
  for (const name of ['ANTHROPIC_API_KEY', 'GEMINI_API_KEY_EXTRA', 'gemini_api_key']) {
    refuses('todofy-core', { GEMINI_API_KEY: privateValue, [name]: privateValue }, name);
  }
});

test('Router provider credentials cannot enter its GitHub deployment map', () => {
  const spec = workerSecretSpec('model-router');
  for (const name of ['ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY']) {
    assert.ok(![...spec.required, ...spec.optional].includes(name));
    refuses('model-router', { ACCESS_OWNER: 'owner@example.test', [name]: privateValue }, name);
  }
});

test('keyless owner maps drop only the exact retired CSRF binding and preserve strict validation', () => {
  for (const worker of ['home', 'links', 'watch', 'mailsort', 'recall', 'tasks', 'todofy', 'model-router']) {
    const spec = workerSecretSpec(worker);
    const legacy = { ...completeMap(worker), CSRF_SIGNING_KEY: 7 };
    const env = { [spec.github_secret]: JSON.stringify(legacy) };
    assert.deepEqual(mergeWorkerSecrets(worker, env, {}, SettingError), completeMap(worker), worker);
    assert.deepEqual(JSON.parse(env[spec.github_secret]), legacy);
    for (const extra of ['csrf_signing_key', 'CSRF_SIGNING_KEY_EXTRA', 'UNDECLARED']) {
      refuses(worker, { ...legacy, [extra]: privateValue }, `${worker}.${extra}`);
    }
    refuses(worker, { ...legacy, [spec.required[0]]: 7 }, worker);
  }
});

test('Home and the Workers that borrow its identity drop the credentials of its retired channel from an older map', () => {
  const retired = ['PLATFORM_OPS_ACCESS_CLIENT_ID', 'PLATFORM_OPS_ACCESS_CLIENT_SECRET', 'PLATFORM_OPS_TOKEN'];
  const older = { ...completeMap('home'), ...Object.fromEntries(retired.map((name) => [name, privateValue])) };
  assert.deepEqual(merge('home', older), completeMap('home'));
  assert.deepEqual(merge('storage', older), merge('storage', completeMap('home')));
  refuses('home', { ...older, UNDECLARED: privateValue });
});

test('the relay cutover strips exactly the three retired inputs and preserves its dispatch token', async () => {
  const wrapper = await import('../../../website-relay/deploy/deploy-vars.mjs');
  const legacy = {
    GITHUB_DISPATCH_TOKEN: privateValue,
    NOTION_TOKEN: 'synthetic-retired-token',
    NOTION_DATA_SOURCE_ID: 'synthetic-retired-source',
    NOTION_WEBHOOK_SECRET: 'synthetic-retired-webhook',
  };
  const env = { WEBSITE_RELAY_WORKER_SECRETS: JSON.stringify(legacy), REQUIRE_COMPLETE_WORKER_SECRETS: 'true' };
  assert.deepEqual(wrapper.generateSecrets(env), { GITHUB_DISPATCH_TOKEN: privateValue });
  assert.deepEqual(JSON.parse(env.WEBSITE_RELAY_WORKER_SECRETS), legacy);
  for (const input of [
    { ...legacy, NOTION_TOKEN_EXTRA: privateValue },
    { ...legacy, notion_token: privateValue },
    { ...legacy, GITHUB_DISPATCH_TOKEN: '' },
    { ...legacy, GITHUB_DISPATCH_TOKEN: 7 },
    { NOTION_TOKEN: privateValue },
  ]) {
    assert.throws(
      () => wrapper.generateSecrets({ ...env, WEBSITE_RELAY_WORKER_SECRETS: JSON.stringify(input) }),
      (error) => error.setting === 'WEBSITE_RELAY_WORKER_SECRETS' && !error.message.includes(privateValue),
    );
  }
});

test('the relay CLI writes a complete private file without printing values or replacing an existing file', (t) => {
  const worker = 'ziyixi-notion-publish';
  const path = join(scratch(t), 'secrets.json');
  const env = {
    [workerSecretSpec(worker).github_secret]: JSON.stringify(completeMap(worker)),
    REQUIRE_COMPLETE_WORKER_SECRETS: 'true',
  };
  const first = node(env, file('../worker-secrets.mjs'), 'secrets', worker, path);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), completeMap(worker));
  const again = node(env, file('../worker-secrets.mjs'), 'secrets', worker, path);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /already exists/);
  silent(first, again);
});

test('on a runner each line of each map value is masked once, and nothing is printed anywhere else', () => {
  const runner = { GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: '1', RUNNER_TEMP: '/tmp/runner' };
  const masked = (values, env) => {
    const out = [];
    maskSecretValues(values, env, (text) => out.push(text));
    return out.join('');
  };
  assert.equal(
    masked(
      ['owner@example.org', 'synthetic%0Avalue', 'first line\r\nsecond line\n}', ' ', 'owner@example.org'],
      runner,
    ),
    [
      '::add-mask::owner@example.org',
      '::add-mask::synthetic%250Avalue',
      '::add-mask::first line',
      '::add-mask::second line',
      '',
    ].join('\n'),
  );
  assert.equal(masked(['owner@example.org'], { GITHUB_ACTIONS: 'true' }), '');
  assert.equal(masked(['owner@example.org'], {}), '');
});

test('the relay CLI masks each value on a runner before it writes the file', (t) => {
  const worker = 'ziyixi-notion-publish';
  const directory = scratch(t);
  const env = {
    [workerSecretSpec(worker).github_secret]: JSON.stringify(completeMap(worker)),
    GITHUB_ACTIONS: 'true',
    GITHUB_RUN_ID: '1',
    RUNNER_TEMP: directory,
  };
  const result = node(env, file('../worker-secrets.mjs'), 'secrets', worker, join(directory, 'secrets.json'));
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.split('\n');
  assert.equal(lines[0], `::add-mask::${privateValue}`);
  assert.ok(lines.slice(1).every((line) => !line.includes(privateValue)));
});

test('the relay wrapper uploads one complete map and propagates the deployed source SHA', (t) => {
  const directory = scratch(t);
  const worker = 'ziyixi-notion-publish';
  const path = join(directory, 'secrets.json');
  const output = join(directory, 'args.json');
  const stub = join(directory, 'stub.mjs');
  const cli = file('../../../website-relay/deploy/deploy-vars.mjs');
  const config = file('../../../website-relay/wrangler.toml');
  const retired = ['NOTION_TOKEN', 'NOTION_DATA_SOURCE_ID', 'NOTION_WEBHOOK_SECRET'];
  const legacy = { ...completeMap(worker), ...Object.fromEntries(retired.map((name) => [name, privateValue])) };
  const env = {
    [workerSecretSpec(worker).github_secret]: JSON.stringify(legacy),
    REQUIRE_COMPLETE_WORKER_SECRETS: 'true',
    GITHUB_SHA: 'a'.repeat(40),
    BUILD_SOURCE_SHA: 'b'.repeat(40),
  };
  const prepare = node(env, cli, 'secrets', path);
  assert.equal(prepare.status, 0, prepare.stderr);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), completeMap(worker));
  writeFileSync(
    stub,
    `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(output)}, JSON.stringify(process.argv.slice(2)))\n`,
  );
  const wrangler = [cli, 'exec', '--', NODE_EXECUTABLE, stub, 'deploy', '--config', config];
  const deploy = node(env, ...wrangler, '--secrets-file', path);
  assert.equal(deploy.status, 0, deploy.stderr);
  assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')).slice(-2), ['--var', `BUILD_SHA:${'b'.repeat(40)}`]);
  const refused = node(env, ...wrangler, '--env', 'preview');
  assert.equal(refused.status, 2);
  silent(prepare, deploy, refused);
});

test('a borrowed owner identity takes only the identity from its source map, which must be valid for the source', () => {
  const spec = workerSecretSpec('newsletter-console');
  assert.equal(spec.identity_from, 'home');
  assert.equal(spec.github_secret, workerSecretSpec('home').github_secret);
  const home = {
    ACCESS_OWNER: 'owner@example.test',
    ACCESS_OWNER_ALIASES: 'alias@example.test',
    CF_ANALYTICS_TOKEN: privateValue,
    CSRF_SIGNING_KEY: privateValue,
  };
  assert.deepEqual(merge('newsletter-console', home), {
    ACCESS_OWNER: 'owner@example.test',
    ACCESS_OWNER_ALIASES: 'alias@example.test',
  });
  // Identity secrets win over the map, as they do for the source itself; a partial source map is fine.
  assert.deepEqual(
    merge('newsletter-console', { CF_ANALYTICS_TOKEN: privateValue }, { ACCESS_OWNER: 'other@example.test' }),
    { ACCESS_OWNER: 'other@example.test' },
  );
  for (const input of [
    { ...home, UNDECLARED: privateValue },
    { ...home, CF_ANALYTICS_TOKEN: 7 },
    { CF_ANALYTICS_TOKEN: privateValue },
  ]) {
    refuses('newsletter-console', input);
  }
  assert.equal(validWorkerSecrets('newsletter-console', { CF_ANALYTICS_TOKEN: privateValue }, false), false);
});

test('each Worker reads its own generated manifest, and a name that is not a plain Worker name reads nothing', () => {
  const manifests = readdirSync(file('../secrets')).filter((name) => name.endsWith('.json'));
  assert.ok(manifests.includes('home.json') && !manifests.includes('ziyixi-website.json'));
  for (const name of manifests) {
    const manifest = JSON.parse(readFileSync(file(`../secrets/${name}`), 'utf8'));
    assert.deepEqual(workerSecretSpec(name.replace(/\.json$/, '')), manifest, name);
  }
  // The assets-only website runs no script and has no manifest.
  for (const worker of [
    'ziyixi-website',
    'no-such-worker',
    '../worker-secrets',
    '..',
    '.',
    'home/../links',
    'secrets/home',
    'home.json',
    'HOME',
    'Home',
    '-home',
    'home\0',
    ' home',
    '',
    'a'.repeat(65),
    '__proto__',
    'constructor',
    'toString',
    '/etc/passwd',
    '%2e%2e',
    'home\\..\\links',
    undefined,
    null,
    7,
    ['home'],
  ]) {
    assert.throws(() => workerSecretSpec(worker), /^Error: Unknown Worker secret declaration$/, String(worker));
    assert.throws(() => validWorkerSecrets(worker, {}, false), /Unknown Worker secret declaration/, String(worker));
    assert.throws(
      () => mergeWorkerSecrets(worker, { DASHBOARD_WORKER_SECRETS: '{}' }, {}, SettingError),
      /Unknown Worker secret declaration/,
      String(worker),
    );
  }
});

test('a borrowed identity validates the source map with the source names its own manifest carries', (t) => {
  const home = workerSecretSpec('home');
  for (const worker of ['newsletter-console', 'storage']) {
    const spec = workerSecretSpec(worker);
    assert.equal(spec.identity_from, 'home', worker);
    assert.deepEqual(spec.source, { required: home.required, optional: home.optional }, worker);
  }
  // Only the Worker's own manifest is read: a copy of this loader beside storage's manifest alone deploys storage.
  const directory = scratch(t);
  mkdirSync(join(directory, 'secrets'));
  copyFileSync(file('../worker-secrets.mjs'), join(directory, 'worker-secrets.mjs'));
  copyFileSync(file('../secrets/storage.json'), join(directory, 'secrets', 'storage.json'));
  const path = join(directory, 'storage-secrets.json');
  const map = { ACCESS_OWNER: 'owner@example.test', CF_ANALYTICS_TOKEN: privateValue, PRIVATE_CATALOG: privateValue };
  const invoke = (worker, value) =>
    node(
      { DASHBOARD_WORKER_SECRETS: JSON.stringify(value) },
      join(directory, 'worker-secrets.mjs'),
      'secrets',
      worker,
      path,
    );
  const written = invoke('storage', map);
  assert.equal(written.status, 0, written.stderr);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { ACCESS_OWNER: 'owner@example.test' });
  rmSync(path);
  // The strict check of the borrowed map survives: a key Home does not declare is refused.
  const undeclared = invoke('storage', { ...map, UNDECLARED: privateValue });
  assert.equal(undeclared.status, 1);
  assert.match(undeclared.stderr, /Invalid or missing deploy setting: DASHBOARD_WORKER_SECRETS/);
  // Home's own manifest is not there, so Home's deploy cannot run from this copy.
  const other = invoke('home', map);
  assert.equal(other.status, 1);
  assert.match(other.stderr, /Unable to prepare the Worker secrets file/);
  silent(written, undeclared, other);
});
