// The cases every app's committed-config test (<app>/deploy/test/wrangler-config.test.mjs) checks the same way, on the
// config as the pinned wrangler of <app>/worker reads it: a production Worker of known keys only, its observability,
// entry and assets, its public vars, the development config and settings that never deploy, and the compatibility date
// its workerd tests run. Each app's test calls the cases that fit with its own facts and keeps its bindings, resources
// and every other rule of its own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ISSUER = /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/;
const HOSTS = /[a-z0-9.-]*ziyixi\.science/g;

/** The text of a TOML file without its comment lines (the values a deploy sends). */
export const uncommented = (text) =>
  text
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');

/**
 * The committed config `CONFIG` read with the pinned wrangler's own raw-config reader of the app whose test is `url`
 * (its import.meta.url, in <app>/deploy/test/): {APP, read, config, values}. `read(path)` reads another config the same
 * way, as plain JSON values (the TOML parser returns null-prototype objects); `values` is the uncommented text.
 */
export async function committedConfig(url, CONFIG) {
  const APP = new URL('../../', url);
  const require = createRequire(new URL('worker/package.json', APP));
  const wrangler = await import(pathToFileURL(require.resolve('wrangler')).href);
  const read = (path) => JSON.parse(JSON.stringify(wrangler.experimental_readRawConfig({ config: path }).rawConfig));
  return { APP, read, config: read(CONFIG), values: uncommented(readFileSync(CONFIG, 'utf8')) };
}

/**
 * The top level is the production Worker `name`: exactly `keys` (a new one is added on purpose), no workers.dev or
 * preview URL, no cron unless `keys` has triggers, the account (`account`, or the shape of one), and, given `host`, its
 * one Custom Domain.
 */
export function productionWorkerCase({ config, keys, name, host, account }) {
  const domain = host === undefined ? '' : ', one Custom Domain';
  test(`the top level is the production Worker: known keys only, no workers.dev or preview URL${domain}`, () => {
    assert.deepEqual(Object.keys(config).sort(), [...keys].sort());
    assert.equal(config.name, name);
    assert.equal(config.workers_dev, false);
    assert.equal(config.preview_urls, false);
    if (!keys.includes('triggers')) assert.equal(config.triggers, undefined);
    // The account every Worker shares (.github/scripts/test_wrangler_configs.py compares it across the apps).
    if (account === undefined) assert.match(config.account_id, /^[a-f0-9]{32}$/);
    else assert.equal(config.account_id, account);
    if (host === undefined) return;
    // The whole host, behind the app's Access application; wrangler applies the list as the complete set.
    assert.deepEqual(config.routes, [{ pattern: host, custom_domain: true }]);
    assert.equal(config.route, undefined);
  });
}

/**
 * No request URL reaches a log: explicit log lines only and no invocation logs. The spans, which carry URLs, are off or
 * (the plugin `tracing`) go to the account's own trace store alone, which keeps none of them; Cloudflare keeps no copy.
 */
export function observabilityCase(config) {
  test('no request URL reaches a log: no invocation logs, and spans go nowhere but to our own store', () => {
    const { traces } = config.observability;
    assert.deepEqual(config.observability, {
      enabled: true,
      logs: { enabled: true, invocation_logs: false },
      traces: traces.enabled ? { enabled: true, destinations: ['traces'], persist: false } : { enabled: false },
    });
  });
}

/** The Worker's entry resolves from the app root, and its assets are `assets` (by default every request first). */
export function entryCase({ APP, config, assets }) {
  test('the entry resolves from the app root, and the assets settings send requests through the Worker', () => {
    assert.equal(config.main, 'worker/src/index.ts');
    assert.ok(existsSync(new URL(config.main, APP)));
    assert.deepEqual(
      config.assets,
      assets ?? {
        directory: 'web/dist',
        binding: 'ASSETS',
        run_worker_first: true,
        not_found_handling: 'single-page-application',
      },
    );
  });
}

/**
 * The vars are exactly `names` (and any of `optional`): the public `host`, the Access issuer and the real AUD; nothing
 * injected (`INJECTED`), personal, secret or for development, and no hostname but `host` in the committed values.
 */
export function varsCase({ config, values, INJECTED, host, names, optional = [] }) {
  test('vars: the public host, the Access issuer and the AUD; nothing injected, secret or for development', () => {
    const declared = Object.keys(config.vars);
    assert.deepEqual(declared.filter((name) => !optional.includes(name)).sort(), [...names].sort());
    assert.equal(config.vars.PUBLIC_HOST, host);
    assert.match(config.vars.ACCESS_ISSUER, ISSUER);
    assert.match(config.vars.ACCESS_AUDIENCE, /^[0-9a-f]{64}$/);
    assert.notEqual(config.vars.ACCESS_AUDIENCE, '0'.repeat(64), "the AUD of the app's Access application");
    assert.match(
      config.vars.ACCESS_AGENT_TOKENS,
      /^[0-9a-f]{32}\.access$/,
      "the owner's agent alone, by its public name",
    );
    for (const { name } of INJECTED) assert.ok(!declared.includes(name), name);
    for (const name of ['ACCESS_OWNER', 'ACCESS_OWNER_ALIASES', 'CSRF_SIGNING_KEY'])
      assert.ok(!declared.includes(name), name);
    for (const name of declared) assert.ok(!name.startsWith('DEV_'), name);
    assert.ok(!values.includes('@'));
    assert.deepEqual([...new Set(values.match(HOSTS))], [host]);
  });
}

/**
 * The development config (wrangler.test.toml beside the production one) is the production `config` without `absent`
 * (routes, account and the bindings a local run has no use for): the same Worker, storage and date, never deployable.
 */
export function devConfigCase({ APP, read, config, absent }) {
  test(`the development config is the production one without ${absent.join(', ')}: never deployable`, () => {
    const path = new URL('wrangler.test.toml', APP);
    const dev = read(fileURLToPath(path));
    assert.equal(dev.name, config.name);
    for (const key of absent) assert.equal(dev[key], undefined, key);
    for (const key of ['durable_objects', 'migrations', 'r2_buckets']) assert.deepEqual(dev[key], config[key], key);
    assert.equal(dev.compatibility_date, config.compatibility_date);
    assert.ok(!readFileSync(path, 'utf8').includes('ziyixi.science'));
  });
}

/**
 * The development-only settings the Worker reads (its `source`, exactly `declared`) can never deploy: not in the
 * committed vars, not injected (`INJECTED`) and not in `secrets` (what the wrapper writes); and neither they nor a
 * personal address are in the committed `values`.
 */
export function devSettingsCase({ APP, config, values, INJECTED, secrets, declared, source = 'worker/src/env.ts' }) {
  test('private inputs, source identity and every declared development setting stay out of production vars', () => {
    const read = readFileSync(new URL(source, APP), 'utf8').matchAll(/readonly (DEV_[A-Z0-9_]+)\?:/g);
    assert.deepEqual([...read].map(([, name]) => name).sort(), [...declared].sort());
    const deployed = [...INJECTED.map(({ name }) => name), ...Object.keys(secrets)];
    for (const name of [...deployed, ...declared]) assert.ok(!Object.hasOwn(config.vars, name), name);
    for (const name of declared) assert.ok(!deployed.includes(name), name);
    assert.ok(!/\bDEV_[A-Z0-9_]+/.test(values));
    assert.ok(!values.includes('@'), 'no personal address in committed values');
  });
}

/**
 * The workerd runtime tests run the committed compatibility date: each Worker of the app's harness names it, or runs
 * tools/worker-test's shared COMPATIBILITY_DATE; at least `minimum` of them.
 */
export function compatibilityDateCase({ APP, config, minimum = 1 }) {
  test('the workerd runtime tests run the committed compatibility date', () => {
    const harness = readFileSync(new URL('worker/test/runtime/harness.ts', APP), 'utf8');
    const named = [...harness.matchAll(/compatibilityDate:\s*(?:'([^']+)'|COMPATIBILITY_DATE\b)/g)];
    const shared = named.some(([, date]) => date === undefined)
      ? readFileSync(new URL('../tools/worker-test/worker-test.mts', APP), 'utf8').match(
          /COMPATIBILITY_DATE = '([^']+)'/,
        )?.[1]
      : undefined;
    const dates = named.map(([, date]) => date ?? shared);
    assert.ok(dates.length >= minimum, `${dates.length} dates`);
    for (const date of dates) assert.equal(date, config.compatibility_date);
  });
}
