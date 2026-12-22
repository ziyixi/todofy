// The committed production config ../../wrangler.toml, read with the pinned wrangler's own raw-config reader
// (worker/node_modules): the shape the Worker "mailsort" needs, nothing personal or injected, its one Custom Domain, one
// SQLite Durable Object, its private backup bucket, a bundled prompt and its authenticated Model Router binding; no direct
// model connection. The cases every app checks the same way are tools/cloud-config/tests/wrangler-config-cases.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CONFIG, INJECTED, OWNER_ONLY_SECRETS } from '../deploy-vars.mjs';
import {
  committedConfig,
  compatibilityDateCase,
  devConfigCase,
  entryCase,
  observabilityCase,
  productionWorkerCase,
  varsCase,
} from '../../../tools/cloud-config/tests/wrangler-config-cases.mjs';

const { APP, read, config, values } = await committedConfig(import.meta.url, CONFIG);
const HOST = 'sort.ziyixi.science';

// Every key the Worker "mailsort" uses; a new one must be added here on purpose (and checked below).
const KEYS = [
  'name',
  'account_id',
  'main',
  'compatibility_date',
  'workers_dev',
  'preview_urls',
  'routes',
  'rules',
  'observability',
  'assets',
  'durable_objects',
  'migrations',
  'r2_buckets',
  'services',
  'vars',
];

productionWorkerCase({ config, keys: KEYS, name: 'mailsort', host: HOST });
observabilityCase(config);
// Every request reaches the Worker first (Access, private headers).
entryCase({ APP, config });

test('one SQLite Durable Object, its backup bucket, bundled prompt, and its Model Router, BackupObjects, mail app and switcher bindings', () => {
  assert.deepEqual(config.durable_objects, { bindings: [{ name: 'MAILSORT', class_name: 'MailsortState' }] });
  assert.deepEqual(config.migrations, [{ tag: 'v1', new_sqlite_classes: ['MailsortState'] }]);
  assert.deepEqual(config.r2_buckets, [{ binding: 'BACKUPS', bucket_name: 'mailsort-backups' }]);
  assert.equal(config.ai, undefined);
  // Model Router for inference, Storage's create-only BackupObjects for the backup's second copy (mailsort-copies),
  // the overview's counts of Mail Hero and Todofy (the Mail entry's GET methods only), and Home's read-only app switcher
  // rows, written into the page.
  assert.deepEqual(config.services, [
    { binding: 'MODEL_ROUTER', service: 'model-router', entrypoint: 'Inference', props: { app: 'mailsort' } },
    {
      binding: 'BACKUP_COPIES',
      service: 'storage',
      entrypoint: 'BackupObjects',
      props: { app: 'mailsort', namespace: 'mailsort-copies' },
    },
    { binding: 'INTAKE', service: 'mail-hero', entrypoint: 'MailIntake' },
    { binding: 'MAIL', service: 'todofy', entrypoint: 'Mail', props: { access: 'read' } },
    { binding: 'SHELL', service: 'home', entrypoint: 'ShellApps' },
  ]);
  assert.deepEqual(config.rules, [{ type: 'Text', globs: ['**/*.txt'], fallthrough: false }]);
  for (const key of ['d1_databases', 'kv_namespaces', 'queues', 'browser']) assert.equal(config[key], undefined, key);
});

test("no secret is declared required: a deploy before the owner's first mint-token run must work, and keeps the grant", () => {
  assert.equal(config.secrets, undefined);
  for (const name of OWNER_ONLY_SECRETS) assert.ok(!values.includes(name), name);
});

varsCase({
  config,
  values,
  INJECTED,
  host: HOST,
  names: ['ACCESS_AUDIENCE', 'ACCESS_ISSUER', 'PUBLIC_HOST'],
  optional: ['COMPARISON_MODEL'],
});

test('the optional comparison model is a Claude model id', () => {
  if (config.vars.COMPARISON_MODEL !== undefined) assert.match(config.vars.COMPARISON_MODEL, /^claude-[a-z0-9-]+$/);
});

devConfigCase({ APP, read, config, absent: ['ai', 'services', 'routes', 'account_id'] });
compatibilityDateCase({ APP, config });
