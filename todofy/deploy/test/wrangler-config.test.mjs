// The committed production config of the core, ../../wrangler.toml (Worker "todofy-core"), read with the pinned
// wrangler's own raw-config reader: no way in from the internet, its D1, backups and neighbours, the bounds of its
// settings, and the test config that repeats its shape.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CONFIG, INJECTED } from '../deploy-vars.mjs';
import { committedConfig, productionWorkerCase } from '../../../tools/cloud-config/tests/wrangler-config-cases.mjs';

const { APP, read, config, values } = await committedConfig(import.meta.url, CONFIG);

// Every key the core uses; a new one is added here on purpose. No routes, assets, cron or binding of an object: only the
// gateway calls it (../../gateway/wrangler.toml).
const KEYS = [
  'name',
  'account_id',
  'main',
  'compatibility_date',
  'workers_dev',
  'preview_urls',
  'observability',
  'd1_databases',
  'r2_buckets',
  'migrations',
  'analytics_engine_datasets',
  'services',
  'vars',
];
productionWorkerCase({ config, keys: KEYS, name: 'todofy-core' });

test('its entry, D1 database and backup bucket', () => {
  assert.equal(config.main, 'worker/src/index.ts');
  assert.ok(existsSync(new URL(config.main, APP)));
  const [database] = config.d1_databases;
  assert.match(database?.database_id ?? '', /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.deepEqual(config.d1_databases, [
    { binding: 'DB', database_name: 'todofy', database_id: database?.database_id, migrations_dir: 'migrations' },
  ]);
  assert.deepEqual(config.r2_buckets, [{ binding: 'BACKUPS', bucket_name: 'todofy-backups' }]);
  // Its spans go nowhere until the account has our own trace store's destination.
  const traces = { enabled: false };
  assert.deepEqual(config.observability, { enabled: true, logs: { enabled: true, invocation_logs: false }, traces });
});

test('vars: only the static ones, each within its bounds; nothing injected, personal or for development', () => {
  const integer = (value, minimum, maximum) =>
    /^(?:0|[1-9][0-9]{0,11})$/.test(value) && Number(value) >= minimum && Number(value) <= maximum;
  const rules = {
    TODOFY_PUBLIC_HOST: (value) => value === 'todofy.ziyixi.science',
    MAIL_SOURCE_ID: (value) => /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value),
    GEMINI_DAILY_TOKEN_BUDGET: (value) => integer(value, 1, 1_000_000_000),
    // RecommendationReport.top_n (proto/todofy/report/v1) is at most 10.
    REPORT_DEFAULT_TOP: (value) => integer(value, 1, 10),
    REPORT_PRECOMPUTE_UTC: (value) => /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(value),
    // At most 14 days of mail still awaiting a decision (worker/src/core/carryover.ts).
    REPORT_CARRYOVER_DAYS: (value) => integer(value, 0, 14),
    LEGACY_TEXT_RETENTION_DAYS: (value) => integer(value, 0, 36_500),
  };
  assert.deepEqual(Object.keys(config.vars).sort(), Object.keys(rules).sort());
  for (const [name, fits] of Object.entries(rules)) assert.ok(fits(config.vars[name]), name);
  for (const { name } of INJECTED) assert.ok(!Object.hasOwn(config.vars, name), name);
  assert.ok(!values.includes('@'));
});

test('the report is stored before the Newsletter reads it at the end of its 06:00 Pacific run, all year', () => {
  const [hour, minute] = config.vars.REPORT_PRECOMPUTE_UTC.split(':').map(Number);
  for (const pacific of [-8, -7]) {
    // The retries come ten minutes apart, so not later than 05:45.
    const local = (hour + pacific) * 60 + minute;
    assert.ok(local >= 4 * 60 && local <= 5 * 60 + 45, `UTC${pacific}: minute ${local}`);
  }
});

test("the test config repeats the core's shape and names nothing of production", () => {
  const tested = read(fileURLToPath(new URL('wrangler.test.toml', APP)));
  for (const key of ['name', 'main', 'compatibility_date', 'migrations', 'analytics_engine_datasets', 'services'])
    assert.deepEqual(tested[key], config[key], key);
  const [database] = tested.d1_databases;
  assert.equal(database.binding, config.d1_databases[0].binding);
  assert.equal(database.migrations_dir, config.d1_databases[0].migrations_dir);
  assert.notEqual(database.database_id, config.d1_databases[0].database_id);
  assert.match(tested.vars.TODOFY_PUBLIC_HOST, /\.localhost$/);
});
