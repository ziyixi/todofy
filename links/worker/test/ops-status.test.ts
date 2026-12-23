/**
 * contracts/ops-v1: the exact bytes the links app's Ops answers for fixed synthetic facts (src/ops-status.ts). Home reads
 * them through its LINKS binding. The healthy and degraded answers are the shared contract fixtures
 * OpsStatus/links-ok.json and OpsStatus/links-degraded.json, which Home and the other contract readers consume; every
 * answer passes the generated schema. All facts are synthetic.
 */
import { readFileSync } from 'node:fs';
import type { StoreReport } from '@ziyixi/backup-kit/store';
import { expect, test } from 'vitest';
import { validate } from '../../../contracts/ops-v1/validate.mjs';
import { login } from '../src/auth.ts';
import type { Env } from '../src/env.ts';
import { handleRequest } from '../src/http.ts';
import { linksStatus } from '../src/ops-status.ts';

const CONTRACT = decodeURIComponent(new URL('../../../contracts/ops-v1/', import.meta.url).pathname);
const SCHEMA = JSON.parse(readFileSync(`${CONTRACT}ops-v1.schema.json`, 'utf8')) as { $defs: Record<string, unknown> };
const fixture = (name: string): unknown => JSON.parse(readFileSync(`${CONTRACT}fixtures/OpsStatus/${name}`, 'utf8'));

/** A binding these auth paths never use: reading any of its members fails the test. */
function unused(binding: string): unknown {
  return new Proxy(
    {},
    {
      get(_target, key) {
        if (typeof key === 'symbol' || key === 'then') return undefined;
        throw new Error(`${binding}.${key} is not used here`);
      },
    },
  );
}

/** The Worker's two bindings, neither of them used by the auth paths below. */
const unusedBindings = (): Pick<Env, 'DB' | 'ASSETS'> => ({
  DB: unused('DB') as D1Database,
  ASSETS: unused('ASSETS') as Fetcher,
});

const NOW = Date.parse('2026-10-28T06:00:00Z');
const HOUR = 3_600_000;
const host = 's.example.org';
/** The object's report with these facts of the backup: no check, no second copy. */
const said = (backup: StoreReport['backup']): StoreReport => ({
  backup,
  verify: null,
  copy: null,
  restoring: false,
  unrestored: null,
});

test('a backup half an hour old: healthy, with its age and time', () => {
  const answer = linksStatus({
    now: NOW,
    host,
    database: true,
    report: said({ status: 'ok', last_backup_at: NOW - HOUR / 2, last_key: '', since: NOW - 40 * 24 * HOUR }),
  });
  expect(JSON.stringify(answer)).toBe(JSON.stringify(fixture('links-ok.json')));
  expect(validate(SCHEMA, 'OpsStatus', answer)).toEqual([]);
});

test('no complete backup for four days and the last job failed: degraded, stale first', () => {
  const answer = linksStatus({
    now: NOW,
    host,
    database: true,
    report: said({ status: 'failed', last_backup_at: NOW - 4 * 24 * HOUR, last_key: '', since: NOW - 40 * 24 * HOUR }),
  });
  expect(JSON.stringify(answer)).toBe(JSON.stringify(fixture('links-degraded.json')));
  expect(validate(SCHEMA, 'OpsStatus', answer)).toEqual([]);
});

test('before the first backup, without the bucket, and without the database', () => {
  const never = linksStatus({
    now: NOW,
    host,
    database: true,
    report: said({ status: 'never', last_backup_at: null, last_key: '', since: null }),
  });
  expect(never).toMatchObject({ health: 'ok', signals: [], counters: { database_ready: 1 }, last_backup_at: null });
  expect(linksStatus({ now: NOW, host, database: true, report: null })).toEqual(never);
  const down = linksStatus({ now: NOW, host: null, database: false, report: null });
  expect(down).toMatchObject({
    health: 'down',
    signals: [{ code: 'status_unavailable', severity: 'critical' }],
    counters: {},
  });
  expect(down.ui_url).toBeNull();
  for (const answer of [never, down]) expect(validate(SCHEMA, 'OpsStatus', answer)).toEqual([]);
});

test('a database that waits for its backup: down for the owner, and critical', () => {
  const report = { ...said({ status: 'never', last_backup_at: null, last_key: '', since: null }), restoring: true };
  const answer = linksStatus({ now: NOW, host, database: true, report });
  expect(answer).toMatchObject({
    modes: { maintenance: true },
    signals: [{ code: 'maintenance_mode', severity: 'critical' }],
  });
  expect(validate(SCHEMA, 'OpsStatus', answer)).toEqual([]);
});

test('auth: missing Access config answers 503 ACCESS_NOT_CONFIGURED and non-bypass CSRF enforces the public origin', async () => {
  const unconfiguredEnv: Env = { ...unusedBindings(), PUBLIC_HOST: host };
  expect(await login.authenticate(new Request('https://s.example.org/_/api/v1/links'), unconfiguredEnv)).toEqual({
    ok: false,
    failure: 'not_configured',
  });
  const response = await handleRequest(new Request('https://s.example.org/_/api/v1/links'), unconfiguredEnv);
  expect(response.status).toBe(503);
  expect(await response.text()).toContain('ACCESS_NOT_CONFIGURED');

  expect(login.allowedOrigins(unconfiguredEnv, new URL('http://127.0.0.1/_/api/v1/links'), false)).toEqual([
    'https://s.example.org',
  ]);
  expect(login.allowedOrigins(unusedBindings(), new URL('https://s.example.org/_/api/v1/links'), false)).toEqual([]);

  const validCsrfRequest = new Request('https://s.example.org/_/api/v1/links', {
    method: 'POST',
    headers: { origin: 'https://s.example.org', 'x-csrf-token': '1', 'content-type': 'application/json' },
    body: '{}',
  });
  expect(await login.checkCsrf(validCsrfRequest, unconfiguredEnv, false)).toBe('ok');

  const loopbackOriginRequest = new Request('http://127.0.0.1/_/api/v1/links', {
    method: 'POST',
    headers: { origin: 'http://127.0.0.1', 'x-csrf-token': '1', 'content-type': 'application/json' },
    body: '{}',
  });
  expect(await login.checkCsrf(loopbackOriginRequest, unconfiguredEnv, false)).toBe('failed');
  expect(await login.checkCsrf(validCsrfRequest, unusedBindings(), false)).toBe('failed');
});
