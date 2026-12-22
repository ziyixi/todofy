// The committed production config ../../wrangler.toml, read with the pinned wrangler's own raw-config
// reader (worker/node_modules). These are the static checks the retired CI config generator made on GitHub
// variables and on the shape it copied; the cases every app checks the same way are
// tools/cloud-config/tests/wrangler-config-cases.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CONFIG, INJECTED, generateSecrets } from '../deploy-vars.mjs';
import {
  committedConfig,
  compatibilityDateCase,
  devSettingsCase,
  entryCase,
  productionWorkerCase,
} from '../../../tools/cloud-config/tests/wrangler-config-cases.mjs';

const { APP, config, values } = await committedConfig(import.meta.url, CONFIG);

const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
// Every key the Worker "home" uses; a new one must be added here on purpose (and checked below).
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
  'durable_objects',
  'migrations',
  'r2_buckets',
  'd1_databases',
  'services',
  'triggers',
  'vars',
];

productionWorkerCase({ config, keys: KEYS, name: 'home' });

test('observability is on, with its default logs and the spans to our own trace store alone', () => {
  assert.deepEqual(config.observability, {
    enabled: true,
    traces: { enabled: true, destinations: ['traces'], persist: false },
  });
});

entryCase({ APP, config });

test('the Durable Object, its settings database, its backup bucket, the Ops service bindings, its second copy and the one cron (no TaskInbox: Home creates no task)', () => {
  assert.deepEqual(config.durable_objects, { bindings: [{ name: 'HOME', class_name: 'HomeState' }] });
  assert.deepEqual(config.migrations, [{ tag: 'v1', new_sqlite_classes: ['HomeState'] }]);
  // The settings pushed without a release (worker/src/settings.ts), nothing else.
  const [{ database_id, ...database }, ...others] = config.d1_databases;
  assert.match(database_id, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.deepEqual([database, others], [{ binding: 'DB', database_name: 'home', migrations_dir: 'migrations' }, []]);
  // HomeState's own backup bucket (docs/backup.md), and no other: Home reads no app's storage.
  assert.deepEqual(config.r2_buckets, [{ binding: 'BACKUPS', bucket_name: 'home-backups' }]);
  // Each app's Ops binding is generated from its app.toml (tools/service-catalog/catalog.py, region `ops-bindings`):
  // its own Worker's Ops, or Fleet's adapter for a VPS app; each binding once. The catalog's check holds the list.
  const ops = config.services.slice(0, -4);
  assert.ok(ops.length > 0);
  assert.equal(new Set(ops.map((service) => service.binding)).size, ops.length);
  for (const service of ops) {
    // A VPS app's status: Fleet's one VpsOps, told the app by the binding's props.
    const vps = service.service === 'fleet' && service.binding !== 'FLEET';
    assert.deepEqual(service, {
      binding: service.binding,
      service: service.service,
      entrypoint: vps ? 'VpsOps' : 'Ops',
      ...(vps ? { props: { app: service.props?.app } } : {}),
    });
    if (vps) assert.match(service.props.app, /^[a-z][a-z0-9-]*$/);
  }
  assert.deepEqual(config.services.slice(-4), [
    // Personal MCP's read-only records of the assistant, for its two pages.
    { binding: 'ASSISTANT_RECORDS', service: 'personal-mcp', entrypoint: 'AssistantRecords' },
    // The trace store's read-only queries, for 请求.
    { binding: 'TRACES', service: 'traces', entrypoint: 'TracesApi' },
    { binding: 'WEBSITE_SYNC', service: 'ziyixi-notion-publish', entrypoint: 'WebsiteSync' },
    // Storage's create-only BackupObjects: HomeState's backup's second copy (docs/backup.md "Second copy").
    {
      binding: 'BACKUP_COPIES',
      service: 'storage',
      entrypoint: 'BackupObjects',
      props: { app: 'home', namespace: 'home-copies' },
    },
  ]);
  assert.deepEqual(config.triggers, { crons: ['*/30 * * * *'] });
});

test('account, route, Access and the canary hour', () => {
  const { vars } = config;
  assert.deepEqual(Object.keys(vars).sort(), [
    'ACCESS_AUDIENCE',
    'ACCESS_ISSUER',
    'ACCOUNT_ID',
    'CANARY_UTC_HOUR',
    'GITHUB_REPOSITORY',
    'PLATFORM_OPS_ORIGIN',
    'PUBLIC_HOST',
  ]);
  assert.match(config.account_id, /^[a-f0-9]{32}$/);
  assert.equal(vars.ACCOUNT_ID, config.account_id);
  assert.match(vars.PUBLIC_HOST, DOMAIN);
  assert.deepEqual(config.routes, [{ pattern: vars.PUBLIC_HOST, custom_domain: true }]);
  assert.match(vars.ACCESS_ISSUER, /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/);
  assert.match(vars.ACCESS_AUDIENCE, /^[a-f0-9]{64}$/);
  // github-actions.ts reads this repository's workflow runs: `owner/name`, written by tools/cloud-config.
  assert.match(vars.GITHUB_REPOSITORY, /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_-][A-Za-z0-9._-]*$/);
  assert.match(vars.CANARY_UTC_HOUR, /^(?:[0-9]|1[0-9]|2[0-3])$/);
  // platform-ops-client.ts's origin: the VPS runtime host only, written by tools/cloud-config.
  assert.match(vars.PLATFORM_OPS_ORIGIN, /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+$/);
});

test('injected values, secrets and dev switches are never committed', () => {
  const names = Object.keys(config.vars);
  for (const { name } of INJECTED) assert.ok(!names.includes(name), name);
  for (const name of [
    'ACCESS_OWNER',
    'ACCESS_OWNER_ALIASES',
    'CSRF_SIGNING_KEY',
    'CF_ANALYTICS_TOKEN',
    'PLATFORM_OPS_TOKEN',
    'PLATFORM_OPS_ACCESS_CLIENT_ID',
    'PLATFORM_OPS_ACCESS_CLIENT_SECRET',
  ])
    assert.ok(!names.includes(name), name);
  assert.deepEqual(
    names.filter((name) => name.startsWith('DEV_')),
    [],
  );
  assert.ok(!values.includes('@'));
});

// The dev-only settings (the loopback login bypass, the pinned request clock) can never be deployed: not committed, not
// added with --var, not uploaded as a secret by deploy/deploy-vars.mjs.
devSettingsCase({
  APP,
  config,
  values,
  INJECTED,
  secrets: generateSecrets({
    DASHBOARD_ACCESS_OWNER: 'owner@example.com',
    DASHBOARD_ACCESS_OWNER_ALIASES: '',
    DASHBOARD_CSRF_SIGNING_KEY: '0'.repeat(64),
    DASHBOARD_CF_ANALYTICS_TOKEN: 'placeholder-analytics-token-0000000000',
  }),
  declared: ['DEV_AUTH_BYPASS', 'DEV_NOW'],
});

compatibilityDateCase({ APP, config, minimum: 3 });
