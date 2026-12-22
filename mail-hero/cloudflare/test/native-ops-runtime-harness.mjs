// The workerd runtime of the Ops tests (native-ops-runtime.test.mjs): Mail Hero's real Worker and coordinator with
// metered D1 statements, and a second Worker that plays the dashboard and reaches Mail Hero only through a service binding with `entrypoint = "Ops"`,
// exactly as README.md prescribes, so every result crossed real RPC. Every result is read back strictly with the
// contract's rules (proto/ops/v1/ops.proto). All mail, addresses and credentials are synthetic.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import {
  FORGET,
  UNPACED,
  buildWorker,
  emptyBucket,
  forget,
  resetD1,
  runtimePool,
  snapshotD1,
  startRuntime,
} from './runtime-harness.mjs';
import * as opsProto from '@ziyixi/proto/ops/v1/ops_pb';
import * as catalogProto from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import { fromWire } from '@ziyixi/proto/wire-json';

export const INBOX = 'inbox@mail.example.org';
export const BACKUP_TOKEN = 'synthetic-backup-machine-token-32-characters';
// Distinctive synthetic mail content that must never appear in an ops output.
export const SECRETS = [
  'Alice',
  'alice',
  'Secretive',
  'merger',
  '机密',
  'zebra',
  'consumer.example.org',
  'synthetic-token',
  '@',
];
export const secretMail = [
  'From: Alice Secretive <alice.secretive@example.org>',
  `To: ${INBOX}`,
  'Cc: bob.hidden@example.org',
  'Subject: Quarterly merger plan 机密',
  'MIME-Version: 1.0',
  'Content-Type: text/plain; charset=UTF-8',
  '',
  'The vault code is 4242-zebra.',
  '',
].join('\r\n');
// Distinctive statements of the three deferrable jobs (IMPLEMENTATION.md 2.5).
export const JOB_SQL = {
  raw_reconcile: "VALUES('raw_reconcile_cursor'",
  lifecycle_retention: 'messages_due_missing_idx',
  canary_cleanup: 'messages_canary_idx',
};
// Statements of work that shed must never stop.
export const KEPT_SQL = {
  repair_parse: 'messages_live_lifecycle_idx',
  repair_due_deliveries: 'deliveries_due_idx',
  alerts_evaluate: 'SELECT * FROM alerts',
  purge_resume: 'content_purge_pending=1',
};

let bundled;
async function script() {
  bundled ??= buildWorker({
    sourcefile: 'native-ops-entry.ts',
    contents: `
    import app from './src/native/index';
    import { emailHandler } from './src/native/ingest';
    import { enqueue } from './src/native/pipeline';
    import { MailCoordinator } from './src/native/coordinator';
    import { Ops as RealOps } from './src/native/ops';
    // Counts and records every D1 statement (first() through all(), as the bounded test does).
    function meter(db, sink) {
      const wrap = (statement, sql) => ({ statement, sql,
        bind: (...values) => wrap(statement.bind(...values), sql),
        async all() { sink(sql); return statement.all() },
        async run() { sink(sql); return statement.run() },
        async first(column) { const row = (await this.all()).results[0] ?? null; return column ? row?.[column] ?? null : row },
        raw() { throw new Error('unmetered_raw') } })
      return { prepare: sql => wrap(db.prepare(sql), sql), exec() { throw new Error('unmetered_exec') },
        async batch(statements) { for (const item of statements) sink(item.sql); return db.batch(statements.map(item => item.statement)) } }
    }
    const opsLog = []
    // The real entrypoint; only its D1 binding is metered.
    export class Ops extends RealOps { constructor(ctx, env) { super(ctx, { ...env, DB: meter(env.DB, sql => opsLog.push(sql)) }) } }
    ${UNPACED}
    // The real coordinator; D1 statements are grouped per alarm invocation.
    export class ProbeCoordinator extends MailCoordinator {
      constructor(state, env) {
        const groups = [[]]
        super(unpaced(state), { ...env, DB: meter(env.DB, sql => groups[groups.length - 1].push(sql)) })
        this.groups = groups; this.probeSQL = state.storage.sql; this.real = state
      }
      async alarm() { this.groups.push([]); return super.alarm() }
      async fetch(request) {
        const path = new URL(request.url).pathname, state = this.real
        ${FORGET}
        if (path === '/__probe/groups') { const value = this.groups.filter(group => group.length); this.groups.splice(0, this.groups.length, []); return Response.json(value) }
        if (path === '/__probe/sql') { const input = await request.json(); return Response.json(this.probeSQL.exec(input.sql, ...(input.values ?? [])).toArray()) }
        return super.fetch(request)
      }
    }
    const coordinator = env => env.COORDINATOR.get(env.COORDINATOR.idFromName('inbox-v1'))
    export default { async fetch(request, env, ctx) {
      const url = new URL(request.url)
      if (url.pathname.startsWith('/__probe/')) return coordinator(env).fetch(new Request('https://coordinator' + url.pathname, request))
      if (url.pathname.startsWith('/__test/coordinator/')) return coordinator(env).fetch(new Request('https://coordinator/' + url.pathname.slice('/__test/coordinator/'.length) + url.search, request))
      if (url.pathname === '/__test/wake') return coordinator(env).fetch('https://coordinator/wake', { method: 'POST' })
      if (url.pathname === '/__test/ops-log') return Response.json(opsLog.splice(0))
      if (url.pathname === '/__test/enqueue') { await enqueue(env, await request.json()); return new Response(null, { status: 204 }) }
      if (url.pathname === '/__test/email') {
        let rejected = ''
        await emailHandler({ from: 'alice.secretive@example.org', to: env.RECEIVE_ADDRESS, raw: request.body, rawSize: Number(request.headers.get('x-raw-size')),
          setReject(reason) { rejected = reason } }, env, ctx)
        return new Response(rejected || null, { status: rejected ? 422 : 204 })
      }
      return app.fetch(request, env, ctx)
    }};`,
  });
  return bundled;
}

export async function waitFor(read, predicate, label, timeout = 15000) {
  const until = Date.now() + timeout;
  let value;
  do {
    value = await read();
    if (predicate(value)) return value;
    await delay(20);
  } while (Date.now() < until);
  assert.fail(`${label}: ${JSON.stringify(value)}`);
}

const pool = runtimePool(async (key) => {
  const { bindings, buckets } = JSON.parse(key);
  const calls = [],
    responses = [];
  const { mf, db, close } = await startRuntime({
    prefix: 'mail-hero-ops-',
    d1Worker: 'mail-hero',
    workers: [
      {
        name: 'mail-hero',
        script: await script(),
        d1Databases: { DB: 'ops-test' },
        r2Buckets: ['MAIL_STORE', ...buckets],
        durableObjects: { COORDINATOR: { className: 'ProbeCoordinator', useSQLite: true } },
        bindings: {
          RECEIVE_ADDRESS: INBOX,
          DEV_AUTH_BYPASS: 'true',
          ACCESS_ISSUER: 'https://synthetic.cloudflareaccess.com',
          ACCESS_AUDIENCE: 'synthetic',
          ACCESS_OWNER: 'owner@example.org',
          CREDENTIAL_KEY: 'a'.repeat(64),
          WEBHOOK_ALLOWED_HOSTS: 'consumer.example.org',
          FORCE_SEND_PAUSED: 'false',
          MAINTENANCE_MODE: 'false',
          PUBLIC_HOST: 'mail-hero.example.net',
          BACKUP_TOKEN,
          ...bindings,
        },
        serviceBindings: { ASSETS: () => new Response('synthetic') },
        outboundService: async (request) => {
          assert.equal(new URL(request.url).hostname, 'consumer.example.org', 'no unexpected outbound fetch');
          calls.push({ body: await request.text(), key: request.headers.get('Idempotency-Key') });
          return new Response(null, { status: responses.shift() ?? 204 });
        },
      },
      // The future dashboard, reduced to a loopback for the test: it only ever calls MAIL_HERO.<method>.
      {
        name: 'dashboard',
        script: `export default { async fetch(request, env) {
          const { method, args } = await request.json()
          try { return Response.json({ ok: await env.MAIL_HERO[method](...args) }) }
          catch (error) { return Response.json({ error: error instanceof Error ? error.message : 'not_an_error' }) }
        } }`,
        serviceBindings: { MAIL_HERO: { name: 'mail-hero', entrypoint: 'Ops' } },
      },
    ],
  });
  const migrated = await snapshotD1(db),
    stores = await Promise.all(['MAIL_STORE', ...buckets].map((name) => mf.getR2Bucket(name, 'mail-hero')));
  async function reset() {
    await forget((path) => mf.dispatchFetch('http://localhost/__test/coordinator' + path, { method: 'POST' }));
    await Promise.all([resetD1(db, migrated), ...stores.map(emptyBucket)]);
    calls.length = responses.length = 0;
  }
  return { mf, db, bucket: stores[0], calls, responses, dashboard: await mf.getWorker('dashboard'), close, reset };
});

/** A runtime with these bindings and buckets as new; it goes back to the pool after the test. */
export async function runtime(t, bindings = {}, buckets = []) {
  const key = JSON.stringify({ bindings, buckets });
  const started = await pool.take(key);
  t.after(() => pool.give(key, started));
  const { mf, db, bucket, calls, responses, dashboard } = started;
  const request = async (path, init) => {
    const response = await mf.dispatchFetch('http://localhost' + path, init);
    const text = await response.text();
    assert.ok(response.ok, `${path}: ${response.status} ${text}`);
    return text ? JSON.parse(text) : null;
  };
  /** One ops call through the service binding; returns the value (validated) or the rejection code. */
  async function ops(method, def, ...args) {
    await request('/__test/ops-log');
    const response = await dashboard.fetch('http://dashboard/', {
      method: 'POST',
      body: JSON.stringify({ method, args }),
    });
    const result = await response.json();
    const statements = await request('/__test/ops-log');
    if (result.error) return { error: result.error, statements };
    // The contract's rules, strictly (the producer's view): it throws on anything ops-v1 (or ops.catalog.v1) refuses.
    fromWire(opsProto[`${def}Schema`] ?? catalogProto[`${def}Schema`], result.ok, { strict: true });
    const text = JSON.stringify(result.ok);
    for (const secret of SECRETS) assert.ok(!text.includes(secret), `${method} output leaks ${secret}: ${text}`);
    return { value: result.ok, statements };
  }
  /** mailhero.ui.v2 through the Worker (the owner's view); a refusal fails the test. */
  const api = (path, method = 'GET', body) =>
    request(`/api/v2${path}`, {
      method,
      headers: { Origin: 'http://localhost', 'X-CSRF-Token': '1', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  async function receive(raw = secretMail) {
    const response = await mf.dispatchFetch('http://localhost/__test/email', {
      method: 'POST',
      headers: { 'x-raw-size': String(Buffer.byteLength(raw)) },
      body: raw,
    });
    assert.equal(response.status, 204, await response.text());
  }
  /** A forward-mode target through the real API (the credential is encrypted by the Worker). */
  async function forwardTarget() {
    const created = await api(`/endpoints?request_id=${crypto.randomUUID()}`, 'POST', {
      display_name: 'Synthetic consumer',
      uri: 'https://consumer.example.org/hooks/mail',
      auth_type: 'bearer',
      credential: 'synthetic-token-not-a-real-secret',
      rate_per_minute: 60,
      timeout_seconds: 2,
    });
    const endpoint = { ...created, id: created.name.slice('endpoints/'.length) };
    await db.prepare("UPDATE app_settings SET mode='forward',current_endpoint_id=? WHERE id=1").bind(endpoint.id).run();
    return endpoint;
  }
  const unthrottle = () =>
    db.batch([
      db.prepare('UPDATE webhook_endpoints SET next_send_at=NULL'),
      db.prepare('UPDATE app_settings SET next_send_at=NULL'),
    ]);
  const counts = async () => ({
    ...(await db
      .prepare('SELECT (SELECT count(*) FROM messages) messages,(SELECT count(*) FROM deliveries) deliveries')
      .first()),
    objects: (await bucket.list()).objects.length,
  });
  /** Wakes the coordinator and collects the D1 statements of one full maintenance cycle (repair, lifecycle, alerts). */
  async function cycle() {
    await request('/__probe/groups');
    await request('/__test/wake', { method: 'POST' });
    const groups = [];
    await waitFor(
      async () => {
        groups.push(...(await request('/__probe/groups')));
        return groups;
      },
      (value) => value.some((group) => group.some((sql) => sql.includes("VALUES('maintenance_phase','repair')"))),
      'maintenance cycle completes',
      20000,
    );
    return groups;
  }
  const ranJobs = (groups) =>
    Object.keys(JOB_SQL).filter((job) => groups.some((group) => group.some((sql) => sql.includes(JOB_SQL[job]))));
  return {
    mf,
    db,
    bucket,
    calls,
    responses,
    request,
    ops,
    api,
    receive,
    forwardTarget,
    unthrottle,
    counts,
    cycle,
    ranJobs,
  };
}
