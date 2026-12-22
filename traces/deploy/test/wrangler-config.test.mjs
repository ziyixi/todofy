// The committed production config ../../wrangler.toml, read with the pinned wrangler's own raw-config reader
// (worker/node_modules): the shape the Worker "traces" needs, nothing personal or injected. One SQLite Durable Object,
// one private bucket and Storage's second copy; no page, cron, D1 or KV.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CONFIG, INJECTED } from '../deploy-vars.mjs';
import {
  committedConfig,
  compatibilityDateCase,
  observabilityCase,
  productionWorkerCase,
} from '../../../tools/cloud-config/tests/wrangler-config-cases.mjs';

const { APP, config, values } = await committedConfig(import.meta.url, CONFIG);
const HOST = 'traces.ziyixi.science';

// Every key the Worker "traces" uses; a new one must be added here on purpose (and checked below).
const KEYS = [
  'name',
  'account_id',
  'main',
  'compatibility_date',
  'workers_dev',
  'preview_urls',
  'routes',
  'observability',
  'durable_objects',
  'migrations',
  'r2_buckets',
  'services',
  'vars',
];

productionWorkerCase({ config, keys: KEYS, name: 'traces', host: HOST });
// Its own traces stay off for good: each export it receives would be exported in turn.
observabilityCase(config);

test('one SQLite Durable Object, one private bucket and the second copy in traces-copies', () => {
  assert.deepEqual(config.durable_objects, { bindings: [{ name: 'TRACES', class_name: 'TracesState' }] });
  assert.deepEqual(config.migrations, [{ tag: 'v1', new_sqlite_classes: ['TracesState'] }]);
  assert.deepEqual(config.r2_buckets, [{ binding: 'BACKUPS', bucket_name: 'traces-backups' }]);
  assert.deepEqual(config.services, [
    {
      binding: 'BACKUP_COPIES',
      service: 'storage',
      entrypoint: 'BackupObjects',
      props: { app: 'traces', namespace: 'traces-copies' },
    },
  ]);
});

test('vars: the public host alone; nothing injected, secret or personal', () => {
  assert.deepEqual(config.vars, { PUBLIC_HOST: HOST });
  for (const { name } of INJECTED) assert.ok(!Object.hasOwn(config.vars, name), name);
  assert.ok(!values.includes('INGEST_TOKEN'));
  assert.ok(!values.includes('@'));
});

compatibilityDateCase({ APP, config });
