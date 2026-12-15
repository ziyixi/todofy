// The committed production config ../../wrangler.toml, read with the pinned wrangler's own raw-config reader
// (worker/node_modules): the shape the Worker "links" needs, nothing personal or injected, and, since L2 (the first
// deploy), the real D1 id and Access AUD and exactly one hostname, the Custom Domain s.ziyixi.science. The assets
// settings are what keeps every short link reaching the Worker: run_worker_first for everything but the launcher's
// hashed files, and no single-page fallback. The daily backup has its private bucket and the Alarm of one Durable
// Object, and no cron trigger.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { CONFIG, INJECTED } from '../deploy-vars.mjs';
import {
  compatibilityDateCase,
  entryCase,
  observabilityCase,
  productionWorkerCase,
  uncommented,
  varsCase,
} from '../../../tools/cloud-config/tests/wrangler-config-cases.mjs';

const APP = new URL('../../', import.meta.url);
const require = createRequire(new URL('worker/package.json', APP));
function parseTomlFallback(text) {
  const root = {};
  let current = root;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[[') && line.endsWith(']]')) {
      const parts = line.slice(2, -2).trim().split('.');
      let target = root;
      for (let i = 0; i < parts.length - 1; i++) target = target[parts[i]] ??= {};
      const list = (target[parts.at(-1)] ??= []);
      current = {};
      list.push(current);
      continue;
    }
    if (line.startsWith('[') && line.endsWith(']')) {
      const parts = line.slice(1, -1).trim().split('.');
      current = root;
      for (const part of parts) current = current[part] ??= {};
      continue;
    }
    const eq = line.indexOf('=');
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (val.startsWith('[{') && val.endsWith('}]')) {
      current[key] = [
        Object.fromEntries(
          val
            .slice(2, -2)
            .split(',')
            .map((pair) => {
              const [k, v] = pair.split('=').map((s) => s.trim());
              return [k, JSON.parse(v)];
            }),
        ),
      ];
    } else {
      current[key] = JSON.parse(val);
    }
  }
  return root;
}
let config;
try {
  const wrangler = await import(pathToFileURL(require.resolve('wrangler')).href);
  config = JSON.parse(JSON.stringify(wrangler.experimental_readRawConfig({ config: CONFIG }).rawConfig));
} catch {
  config = parseTomlFallback(readFileSync(CONFIG, 'utf8'));
}
const values = uncommented(readFileSync(CONFIG, 'utf8'));
// The one hostname (L2): the short links and, under /_/, the launcher behind the path-scoped Access app "links".
const HOST = 's.ziyixi.science';

// Every key the Worker "links" uses; a new one must be added here on purpose (and checked below).
const KEYS = [
  'name',
  'account_id',
  'main',
  'compatibility_date',
  'workers_dev',
  'preview_urls',
  'routes',
  'observability',
  'assets',
  'd1_databases',
  'r2_buckets',
  'durable_objects',
  'migrations',
  'services',
  'triggers',
  'vars',
];

// Exactly one hostname since L2, the Custom Domain s.ziyixi.science, and PUBLIC_HOST names it.
productionWorkerCase({ config, keys: KEYS, name: 'links', host: HOST });

test("two service bindings: Storage's create-only BackupObjects in links-copies, and Home's app switcher rows", () => {
  assert.deepEqual(config.services, [
    {
      binding: 'BACKUP_COPIES',
      service: 'storage',
      entrypoint: 'BackupObjects',
      props: { app: 'links', namespace: 'links-copies' },
    },
    { binding: 'SHELL', service: 'home', entrypoint: 'ShellApps' },
  ]);
});

observabilityCase(config);

// Every path but the launcher files reaches the Worker, and the asset layer never answers a key with the page (no
// not_found_handling or html_handling).
entryCase({
  APP,
  config,
  assets: { directory: 'web/dist', binding: 'ASSETS', run_worker_first: ['/*', '!/_/assets/*'] },
});

test('D1 with a real database id (L2), and its migrations', () => {
  // The id is the account's, generated from config/resources.toml (its generated check holds the two equal).
  const [database] = config.d1_databases;
  assert.match(database?.database_id ?? '', /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.deepEqual(config.d1_databases, [
    {
      binding: 'DB',
      database_name: 'links',
      database_id: database?.database_id,
      migrations_dir: 'migrations',
    },
  ]);
  assert.ok(existsSync(new URL('migrations/0001_init.sql', APP)));
});

test('the daily backup: the private bucket links-backups and one SQLite Durable Object, and no cron trigger', () => {
  assert.deepEqual(config.r2_buckets, [{ binding: 'BACKUPS', bucket_name: 'links-backups' }]);
  assert.deepEqual(config.durable_objects, { bindings: [{ name: 'BACKUP_ALARM', class_name: 'LinksBackup' }] });
  assert.deepEqual(config.migrations, [{ tag: 'v1', new_sqlite_classes: ['LinksBackup'] }]);
  // An empty list, not a missing one: only it removes the five-minute trigger the backup had (Workers Free has five).
  assert.deepEqual(config.triggers, { crons: [] });
});

// The AUD of the Access app "links".
varsCase({ config, values, INJECTED, host: HOST, names: ['ACCESS_AUDIENCE', 'ACCESS_ISSUER', 'PUBLIC_HOST'] });

compatibilityDateCase({ APP, config });
