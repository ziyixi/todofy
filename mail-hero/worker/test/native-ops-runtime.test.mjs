// contracts/ops-v1 and ops.catalog.v1 in workerd with real D1, R2 and the SQLite Durable Object, each call over the
// service binding a second Worker (the future dashboard) uses (native-ops-runtime-harness.mjs). All mail, addresses and
// credentials are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { INBOX, JOB_SQL, KEPT_SQL, runtime, secretMail, waitFor } from './native-ops-runtime-harness.mjs';
import { buildPayload, syntheticCanaryMail } from '../src/pipeline.ts';
import { STATUS_MAX_D1_STATEMENTS } from '../src/ops-core.ts';
import { DEFERRABLE_JOBS } from '../src/ops-guard.ts';

test(
  'workerd Ops: status and setGuard over the service binding, bounded and content-free',
  { timeout: 120000 },
  async (t) => {
    const { db, ops, receive, forwardTarget, request } = await runtime(t);
    await forwardTarget();
    await receive();
    await waitFor(
      () => db.prepare('SELECT parse_state FROM messages LIMIT 1').first(),
      (row) => row?.parse_state === 'ready',
      'mail parsed',
    );
    await waitFor(
      () => db.prepare('SELECT state FROM deliveries LIMIT 1').first(),
      (row) => row?.state === 'delivered',
      'mail delivered',
    );

    const normal = await ops('status', 'OpsStatus');
    assert.equal(normal.value.app, 'mail-hero');
    assert.ok(
      normal.statements.length <= STATUS_MAX_D1_STATEMENTS,
      `status used ${normal.statements.length} D1 statements`,
    );
    assert.ok(
      normal.statements.every((sql) => /^\s*SELECT/i.test(sql)),
      'status never writes',
    );
    assert.equal(normal.value.ui_url, 'https://mail-hero.example.net/');
    assert.deepEqual(normal.value.modes, {
      maintenance: false,
      force_send_paused: false,
      send_paused: false,
      forwarding: true,
      backup_active: false,
    });
    assert.equal(normal.value.counters.ingest_today_messages, 1);
    assert.ok(normal.value.counters.capacity_used_bytes > 0);
    // Only the never-backed-up signal of a fresh install may be active.
    assert.deepEqual(
      normal.value.signals.map((signal) => signal.code).filter((code) => code !== 'backup_stale'),
      [],
    );

    // Owner pause: a signal that costs nothing and a mode, so the app itself is well.
    await db.prepare('UPDATE app_settings SET send_paused=1 WHERE id=1').run();
    const paused = await ops('status', 'OpsStatus');
    assert.equal(paused.value.health, 'ok');
    assert.equal(paused.value.modes.send_paused, true);
    assert.ok(paused.value.signals.some((signal) => signal.code === 'send_paused' && signal.severity === 'info'));
    await db.prepare('UPDATE app_settings SET send_paused=0 WHERE id=1').run();

    // An active alert row carries its activation time into `since`.
    await db
      .prepare(
        `INSERT INTO alerts(code,active,severity,metrics_json,first_seen_at,last_seen_at,last_event_day,active_since)
    VALUES('parse_failed',1,'warning','{}','2026-09-01T00:00:00.000Z','2026-09-29T00:00:00.000Z','2026-09-29','2026-09-28T07:00:00.000Z')`,
      )
      .run();
    await db.prepare("UPDATE messages SET parse_state='failed',parse_error='synthetic_error'").run();
    const failed = await ops('status', 'OpsStatus');
    assert.deepEqual(
      failed.value.signals.find((signal) => signal.code === 'parse_failed'),
      {
        code: 'parse_failed',
        severity: 'critical',
        metrics: { count: 1, cause_synthetic_error: 1 },
        since: '2026-09-28T07:00:00.000Z',
      },
    );

    // setGuard: idempotent, bounded, rejects with the code only, expires by itself.
    const until = new Date(Date.now() + 6 * 3600_000).toISOString();
    const shed = await ops('setGuard', 'GuardState', { level: 'shed', reason: 'd1_reads_high', until });
    assert.equal(shed.statements.length, 0, 'the guard is Durable Object storage only');
    assert.deepEqual(shed.value.deferred, [...DEFERRABLE_JOBS]);
    assert.deepEqual(
      (await ops('setGuard', 'GuardState', { level: 'shed', reason: 'd1_reads_high', until })).value,
      shed.value,
      'same request, same set_at',
    );
    const status = await ops('status', 'OpsStatus');
    assert.deepEqual(status.value.guard, shed.value);
    assert.ok(
      status.value.signals.some((signal) => signal.code === 'guard_shed' && signal.metrics.seconds_left > 21000),
    );
    for (const input of [
      { level: 'shed', reason: 'd1_reads_high', until: new Date(Date.now() + 37 * 3600_000).toISOString() },
      { level: 'shed', reason: 'Free text', until },
      { level: 'normal', reason: 'x', until },
      { level: 'shed', reason: 'x', until, subject: 'x' },
    ]) {
      assert.deepEqual((await ops('setGuard', 'GuardState', input)).error, 'invalid_input', JSON.stringify(input));
    }
    assert.deepEqual((await ops('status', 'OpsStatus')).value.guard, shed.value, 'refused requests change nothing');
    const brief = await ops('setGuard', 'GuardState', {
      level: 'shed',
      reason: 'brief_test',
      until: new Date(Date.now() + 1500).toISOString(),
    });
    assert.equal(brief.value.level, 'shed');
    await delay(1800);
    const expired = await ops('status', 'OpsStatus');
    assert.deepEqual(
      expired.value.guard,
      { level: 'normal', reason: null, until: null, set_at: null, deferred: [] },
      'expired without an alarm',
    );
    assert.ok(!expired.value.signals.some((signal) => signal.code === 'guard_shed'));
    await ops('setGuard', 'GuardState', { level: 'shed', reason: 'd1_reads_high', until });
    assert.deepEqual(
      (await ops('setGuard', 'GuardState', { level: 'normal', reason: 'quota_recovered', until: null })).value.level,
      'normal',
    );
    assert.equal((await ops('status', 'OpsStatus')).value.guard.level, 'normal');
    // Unknown methods are not part of the entrypoint; internal helpers are not reachable.
    assert.match((await ops('buildStatus', 'OpsStatus')).error, /not_an_error|does not implement|not a function|RPC/i);
    // A snapshot lease shows as a mode and an info signal.
    const headers = { 'Content-Type': 'application/json' };
    const begun = await request('/__test/coordinator/backup/begin', {
      method: 'POST',
      headers,
      body: JSON.stringify({ lease_seconds: 300 }),
    });
    const backup = await ops('status', 'OpsStatus');
    assert.equal(backup.value.modes.backup_active, true);
    assert.ok(backup.value.signals.some((signal) => signal.code === 'backup_active' && signal.severity === 'info'));
    await request('/__test/coordinator/backup/cancel', {
      method: 'POST',
      headers,
      body: JSON.stringify({ backup_id: begun.backup_id }),
    });
  },
);

test(
  'workerd Ops: op_catalog over the service binding: refusals, idempotency, not_found and a backup_now to its end',
  { timeout: 120000 },
  async (t) => {
    const { db, ops, request, receive } = await runtime(t, { NATIVE_BACKUP_ENABLED: 'true' }, ['BACKUP_STORE']);
    // Automatic backups are on (backup_now is refused otherwise); the day's snapshot counts as taken, so the one below is
    // the operation's own.
    const [control] = await request('/__probe/sql', {
      method: 'POST',
      body: JSON.stringify({ sql: 'SELECT value FROM native_backup_control WHERE id=1' }),
    });
    await request('/__probe/sql', {
      method: 'POST',
      body: JSON.stringify({
        sql: 'UPDATE native_backup_control SET value=? WHERE id=1',
        values: [
          JSON.stringify({
            ...JSON.parse(control.value),
            phase: 'complete',
            marker: { verified_at: new Date().toISOString() },
          }),
        ],
      }),
    });
    await receive();
    await waitFor(
      () => db.prepare('SELECT parse_state FROM messages LIMIT 1').first(),
      (row) => row?.parse_state === 'ready',
      'mail parsed',
    );
    assert.ok((await ops('status', 'OpsStatus')).value.capabilities.includes('op_catalog'));
    const input = {
      run_id: 'op-2026-11-28-3f9c1a2b',
      op: 'backup_now',
      target: null,
      until: null,
      reason: 'backup_stale',
      via: 'agent',
    };
    const unknown = await ops('runOp', 'OpRun', { ...input, run_id: 'op-2026-11-28-00000001', op: 'reboot' });
    assert.deepEqual([unknown.value.state, unknown.value.code], ['refused', 'unknown_op']);
    assert.deepEqual(
      (await ops('runOp', 'OpRun', { ...input, run_id: 'op-2026-11-28-00000001', op: 'reboot' })).value,
      unknown.value,
      'idempotent per run_id',
    );
    assert.equal(
      (await ops('runOp', 'OpRun', { ...input, run_id: 'op-2026-11-28-00000001' })).value.code,
      'run_id_reused',
    );
    for (const bad of [
      { ...input, run_id: 'bad id' },
      { ...input, via: 'mallory' },
      { ...input, reason: 'Free text' },
      { ...input, subject: 'x' },
      { run_id: input.run_id },
    ]) {
      assert.equal((await ops('runOp', 'OpRun', bad)).error, 'invalid_input', JSON.stringify(bad));
    }
    assert.equal((await ops('getOpRun', 'OpRun', 'op-2026-11-28-99999999')).error, 'not_found');
    assert.equal((await ops('getOpRun', 'OpRun', 'not a run')).error, 'invalid_input');

    const started = await ops('runOp', 'OpRun', input);
    assert.equal(started.value.state, 'queued');
    assert.deepEqual(started.statements, [], 'the entrypoint reads no D1; the coordinator makes its one read');
    const done = await waitFor(
      () => ops('getOpRun', 'OpRun', input.run_id),
      (result) => result.value?.state === 'succeeded',
      'backup_now succeeds',
      60000,
    );
    assert.deepEqual(done.statements, [], "getOpRun reads the coordinator's ledger only");
    assert.ok(done.value.counters.files > 1 && done.value.counters.bytes > 0, JSON.stringify(done.value));
    assert.ok((await ops('status', 'OpsStatus')).value.last_backup_at, 'a complete backup');
    assert.equal((await ops('runOp', 'OpRun', { ...input, run_id: 'op-2026-11-28-00000002' })).value.code, 'daily_cap');
  },
);

test(
  'workerd Ops: retry_failed_deliveries sends a failed event again with its identity and leaves a structural failure alone',
  { timeout: 120000 },
  async (t) => {
    const { db, calls, responses, ops, forwardTarget, receive, unthrottle } = await runtime(t);
    const input = {
      run_id: 'op-2026-11-28-3f9c1a2b',
      op: 'retry_failed_deliveries',
      target: null,
      until: null,
      reason: 'delivery_failed',
      via: 'agent',
    };
    const archive = await ops('runOp', 'OpRun', { ...input, run_id: 'op-2026-11-28-00000001' });
    assert.deepEqual([archive.value.state, archive.value.code], ['refused', 'forwarding_off']);
    assert.deepEqual(archive.statements, [], 'the entrypoint reads no D1; the coordinator makes its one read');
    await forwardTarget();
    // Two mails whose first attempts get 503; then one ran out of its attempt window and the consumer refused the other's
    // bytes (as deliverJob records them).
    const event = async (raw, label) => {
      responses.push(503);
      await unthrottle();
      await receive(raw);
      return (
        await waitFor(
          () => db.prepare("SELECT event_id FROM deliveries WHERE state='retry_wait'").first(),
          (row) => !!row,
          `${label} retrying`,
        )
      ).event_id;
    };
    const expired = await event(secretMail, 'first mail');
    await db
      .prepare("UPDATE deliveries SET state='failed',last_error='retry_window_expired' WHERE event_id=?")
      .bind(expired)
      .run();
    const refused = await event(secretMail.replace('Quarterly merger plan', 'Quarterly merger memo'), 'second mail');
    await db.prepare("UPDATE deliveries SET state='failed',last_error='http_422' WHERE event_id=?").bind(refused).run();
    const failedCount = async () =>
      (await ops('status', 'OpsStatus')).value.signals.find((signal) => signal.code === 'delivery_failed')?.metrics
        .count ?? 0;
    assert.equal(await failedCount(), 2);

    await unthrottle();
    const run = await ops('runOp', 'OpRun', input);
    assert.deepEqual([run.value.state, run.value.code, run.value.counters], ['succeeded', null, { retried: 1 }]);
    assert.deepEqual(run.statements, []);
    const sent = await waitFor(
      () => db.prepare('SELECT state,retry_mode,attempt_count FROM deliveries WHERE event_id=?').bind(expired).first(),
      (row) => row?.state === 'delivered',
      'the retried event is delivered',
    );
    assert.deepEqual([sent.retry_mode, sent.attempt_count], ['once', 2]);
    const attempts = calls.filter((call) => call.key === expired);
    assert.equal(attempts.length, 2);
    assert.equal(attempts[1].body, attempts[0].body, 'the same event ID and frozen bytes');
    assert.equal(calls.filter((call) => call.key === refused).length, 1, 'the structural failure is not sent again');
    assert.equal(
      (await db.prepare('SELECT state FROM deliveries WHERE event_id=?').bind(refused).first()).state,
      'failed',
    );
    assert.equal((await db.prepare('SELECT count(*) n FROM deliveries').first()).n, 2, 'no new event');
    assert.equal(await failedCount(), 1, 'the delivery_failed signal counts one less');
    assert.deepEqual((await ops('runOp', 'OpRun', input)).value, run.value, 'idempotent per run_id');
    assert.deepEqual((await ops('getOpRun', 'OpRun', input.run_id)).value, run.value);
    assert.equal(
      (await ops('runOp', 'OpRun', { ...input, run_id: 'op-2026-11-28-00000002' })).value.code,
      'nothing_to_retry',
    );
    await db.prepare("UPDATE deliveries SET state='failed',last_error='http_503' WHERE event_id=?").bind(expired).run();
    await db.prepare('UPDATE app_settings SET send_paused=1 WHERE id=1').run();
    assert.equal(
      (await ops('runOp', 'OpRun', { ...input, run_id: 'op-2026-11-28-00000003' })).value.code,
      'send_paused',
      "the owner's pause",
    );
    assert.equal(
      (await db.prepare('SELECT state FROM deliveries WHERE event_id=?').bind(expired).first()).state,
      'failed',
      'nothing set pending',
    );
  },
);

test(
  'workerd Ops: pause_sending holds delivery while mail is still received and parsed; an end run sends at once',
  { timeout: 120000 },
  async (t) => {
    const { db, calls, ops, api, request, forwardTarget, receive, unthrottle } = await runtime(t);
    await forwardTarget();
    const input = {
      run_id: 'op-2026-11-28-3f9c1a2b',
      op: 'pause_sending',
      target: null,
      until: new Date(Date.now() + 2 * 3_600_000).toISOString(),
      reason: 'endpoint_blocked',
      via: 'owner_mcp',
    };
    const held = await ops('runOp', 'OpRun', input);
    assert.deepEqual([held.value.state, held.value.code, held.value.effect_until], ['succeeded', null, input.until]);
    assert.deepEqual(held.statements, [], 'no D1 statement');
    const status = (await ops('status', 'OpsStatus')).value;
    const signal = status.signals.find((item) => item.code === 'op_paused');
    assert.equal(signal.severity, 'info');
    assert.ok(signal.metrics.seconds_left > 7000 && signal.metrics.seconds_left <= 7200, JSON.stringify(signal));
    assert.equal(status.health, 'ok', 'an info signal');
    assert.equal(status.modes.force_send_paused, false, 'the deployment variable is unchanged');

    // New mail is received, parsed and archived; its event is created and waits.
    await unthrottle();
    await receive();
    const eventID = (
      await waitFor(
        () =>
          db
            .prepare(
              "SELECT d.event_id FROM deliveries d JOIN messages m ON m.id=d.message_id WHERE m.parse_state='ready'",
            )
            .first(),
        (row) => !!row,
        'mail parsed and its event created',
      )
    ).event_id;
    await waitFor(
      () =>
        request('/__probe/sql', {
          method: 'POST',
          body: JSON.stringify({ sql: "SELECT count(*) n FROM jobs WHERE id LIKE 'deliver:%'" }),
        }),
      (rows) => rows[0].n === 0,
      'the delivery job ran and ended held',
    );
    assert.equal(calls.length, 0, 'nothing sent while held');
    assert.equal(
      (await db.prepare('SELECT state FROM deliveries WHERE event_id=?').bind(eventID).first()).state,
      'pending',
    );
    assert.equal((await api('/settings')).effective_send_paused, true, 'the owner sees sending held');
    assert.equal(
      (await api('/deliveries')).deliveries.find((item) => item.name === `deliveries/${eventID}`).effective_state,
      'paused',
    );
    const retry = await ops('runOp', 'OpRun', {
      ...input,
      run_id: 'op-2026-11-28-00000061',
      op: 'retry_failed_deliveries',
      until: null,
    });
    assert.deepEqual([retry.value.state, retry.value.code], ['refused', 'op_paused']);

    // An end: an until at or before now. The repair pass schedules the held event at once and it is sent.
    const end = await ops('runOp', 'OpRun', {
      ...input,
      run_id: 'op-2026-11-28-00000062',
      until: new Date(Date.now() - 1000).toISOString(),
    });
    assert.deepEqual([end.value.state, end.value.effect_until, end.value.counters], ['succeeded', null, { ended: 1 }]);
    await waitFor(
      () => db.prepare('SELECT state FROM deliveries WHERE event_id=?').bind(eventID).first(),
      (row) => row?.state === 'delivered',
      'sent after the end',
      30000,
    );
    assert.equal(calls.length, 1);
    assert.equal(
      (await ops('status', 'OpsStatus')).value.signals.some((item) => item.code === 'op_paused'),
      false,
    );
    assert.equal(
      (await ops('getOpRun', 'OpRun', input.run_id)).value.effect_until,
      input.until,
      'the earlier run keeps the end it set',
    );
    assert.equal((await api('/settings')).effective_send_paused ?? false, false, 'false is left out on the wire');
  },
);

test(
  'workerd Ops: canary queued once per run, delivered with the golden marker, held runs create nothing',
  { timeout: 120000 },
  async (t) => {
    const { db, bucket, calls, responses, ops, api, request, forwardTarget, unthrottle, counts, receive, cycle } =
      await runtime(t);
    assert.deepEqual((await ops('startCanary', 'StartCanaryResult', { run_id: 'canary-2026-09-28' })).value, {
      event_id: null,
      state: 'unavailable',
      reason: 'no_endpoint',
    });
    const endpoint = await forwardTarget();
    responses.push(503);
    const started = await ops('startCanary', 'StartCanaryResult', { run_id: 'canary-2026-09-29' });
    assert.equal(started.value.state, 'queued');
    const eventID = started.value.event_id;
    assert.ok(
      started.statements.slice(0, 2).every((sql) => /^\s*SELECT/i.test(sql)),
      'two reads before any write',
    );
    assert.deepEqual(
      (await ops('startCanary', 'StartCanaryResult', { run_id: 'canary-2026-09-29' })).value,
      started.value,
      'idempotent per run_id',
    );
    const canary = await db
      .prepare(
        'SELECT m.id,m.origin,m.received_at,m.canary_run_id,d.retry_mode FROM deliveries d JOIN messages m ON m.id=d.message_id WHERE d.event_id=?',
      )
      .bind(eventID)
      .first();
    assert.deepEqual(
      [canary.origin, canary.canary_run_id, canary.retry_mode],
      ['synthetic_test', 'canary-2026-09-29', 'auto'],
    );

    // First attempt: 503, a durable retry of the same event.
    await waitFor(
      () => db.prepare('SELECT state FROM deliveries WHERE event_id=?').bind(eventID).first(),
      (row) => row?.state === 'retry_wait',
      '503 is a retry',
    );
    const pending = await ops('canaryDelivery', 'CanaryDelivery', eventID);
    assert.deepEqual(pending.value, { state: 'pending', attempts: 1, last_http_status: 503, error_code: 'http_503' });
    assert.equal(pending.statements.length, 1, 'canaryDelivery is one statement');
    // The consumer received exactly the bytes Mail Hero's builder makes for this canary.
    assert.equal(calls.length, 1);
    const expected = buildPayload({
      eventID,
      messageID: canary.id,
      receivedAt: canary.received_at,
      parsed: JSON.parse(JSON.stringify(syntheticCanaryMail())),
      address: INBOX,
      currentAddress: INBOX,
      canary: { run_id: 'canary-2026-09-29' },
    });
    assert.equal(calls[0].body, expected);
    assert.deepEqual(JSON.parse(calls[0].body).canary, { run_id: 'canary-2026-09-29' });
    assert.equal(calls[0].key, eventID);
    // Retry now instead of after the backoff.
    await db
      .prepare("UPDATE deliveries SET next_attempt_at='2000-01-01T00:00:00.000Z' WHERE event_id=?")
      .bind(eventID)
      .run();
    await unthrottle();
    await request('/__test/enqueue', { method: 'POST', body: JSON.stringify({ type: 'deliver', eventID }) });
    await waitFor(
      () => db.prepare('SELECT state FROM deliveries WHERE event_id=?').bind(eventID).first(),
      (row) => row?.state === 'delivered',
      'canary delivered',
    );
    const delivered = await ops('canaryDelivery', 'CanaryDelivery', eventID);
    assert.equal(delivered.value.state, 'delivered');
    assert.equal(delivered.value.attempts, 2);
    assert.equal(delivered.value.last_http_status, 204);
    assert.equal(calls[1].body, calls[0].body, 'a retry sends the frozen bytes');
    assert.deepEqual(
      (await ops('startCanary', 'StartCanaryResult', { run_id: 'canary-2026-09-29' })).value,
      started.value,
      'still the same event after delivery',
    );

    // The owner sees it only as a labelled delivery, never in the inbox.
    const listed = (await api('/deliveries')).deliveries.find((item) => item.name === `deliveries/${eventID}`);
    assert.equal(listed.canary, true);
    assert.equal((await api('/messages')).messages, undefined);
    // A real mail's event reads unknown, as does an unknown ID; malformed IDs are invalid_input.
    await unthrottle();
    await receive();
    const real = await waitFor(
      () =>
        db
          .prepare(
            "SELECT d.event_id,d.state FROM deliveries d JOIN messages m ON m.id=d.message_id WHERE m.origin='cloudflare'",
          )
          .first(),
      (row) => row?.state === 'delivered',
      'real mail delivered',
    );
    assert.deepEqual((await ops('canaryDelivery', 'CanaryDelivery', real.event_id)).value, {
      state: 'unknown',
      attempts: 0,
    });
    assert.equal(JSON.parse(calls.at(-1).body).canary, undefined, 'real mail carries no canary marker');
    assert.equal(
      (await api('/deliveries')).deliveries.find((item) => item.name === `deliveries/${real.event_id}`).canary,
      undefined,
    );
    assert.deepEqual((await ops('canaryDelivery', 'CanaryDelivery', crypto.randomUUID())).value, {
      state: 'unknown',
      attempts: 0,
    });
    assert.equal((await ops('canaryDelivery', 'CanaryDelivery', 'not-an-event')).error, 'invalid_input');
    assert.equal((await ops('startCanary', 'StartCanaryResult', { run_id: 'bad run' })).error, 'invalid_input');

    // Held runs are reported and create nothing: no rows, no R2 objects.
    const before = await counts();
    const held = async (label, change, undo, expected) => {
      await change();
      const result = await ops('startCanary', 'StartCanaryResult', { run_id: `canary-held-${label}` });
      assert.deepEqual(result.value, expected, label);
      assert.deepEqual(await counts(), before, `${label} created nothing`);
      await undo();
    };
    await held(
      'settings',
      () => db.prepare('UPDATE app_settings SET send_paused=1').run(),
      () => db.prepare('UPDATE app_settings SET send_paused=0').run(),
      { event_id: null, state: 'paused', reason: 'settings_paused' },
    );
    await held(
      'endpoint',
      () => db.prepare('UPDATE webhook_endpoints SET paused=1').run(),
      () => db.prepare('UPDATE webhook_endpoints SET paused=0').run(),
      { event_id: null, state: 'paused', reason: 'endpoint_paused' },
    );
    await held(
      'blocked',
      () => db.prepare("UPDATE endpoint_revisions SET blocked_reason='http_401'").run(),
      () => db.prepare('UPDATE endpoint_revisions SET blocked_reason=NULL').run(),
      { event_id: null, state: 'paused', reason: 'endpoint_blocked' },
    );
    await held(
      'archive',
      () => db.prepare("UPDATE app_settings SET mode='archive'").run(),
      () => db.prepare("UPDATE app_settings SET mode='forward'").run(),
      { event_id: null, state: 'unavailable', reason: 'no_endpoint' },
    );
    const headers = { 'Content-Type': 'application/json' };
    let lease;
    await held(
      'backup',
      async () => {
        lease = await request('/__test/coordinator/backup/begin', {
          method: 'POST',
          headers,
          body: JSON.stringify({ lease_seconds: 300 }),
        });
      },
      () =>
        request('/__test/coordinator/backup/cancel', {
          method: 'POST',
          headers,
          body: JSON.stringify({ backup_id: lease.backup_id }),
        }),
      { event_id: null, state: 'unavailable', reason: 'backup_active' },
    );
    await held(
      'capacity',
      () => db.prepare('UPDATE app_settings SET logical_limit_bytes=logical_bytes').run(),
      () => db.prepare('UPDATE app_settings SET logical_limit_bytes=5368709120').run(),
      { event_id: null, state: 'unavailable', reason: 'capacity' },
    );

    // A canary held after it was queued reads paused, never failed.
    await db.prepare('UPDATE webhook_endpoints SET paused=1 WHERE id=?').bind(endpoint.id).run();
    const second = await ops('startCanary', 'StartCanaryResult', { run_id: 'canary-2026-09-30' });
    assert.equal(second.value.event_id, null, 'paused endpoint: not queued');
    await db.prepare('UPDATE webhook_endpoints SET paused=0 WHERE id=?').bind(endpoint.id).run();
    responses.push(503);
    await unthrottle();
    const third = await ops('startCanary', 'StartCanaryResult', { run_id: 'canary-2026-09-30' });
    await waitFor(
      () => db.prepare('SELECT state FROM deliveries WHERE event_id=?').bind(third.value.event_id).first(),
      (row) => row?.state === 'retry_wait',
      'retrying',
    );
    await db.prepare('UPDATE app_settings SET send_paused=1').run();
    assert.deepEqual((await ops('canaryDelivery', 'CanaryDelivery', third.value.event_id)).value, {
      state: 'paused',
      attempts: 1,
      last_http_status: 503,
      error_code: 'http_503',
    });
    assert.equal(
      (await ops('startCanary', 'StartCanaryResult', { run_id: 'canary-2026-09-30' })).value.event_id,
      third.value.event_id,
      'idempotent while paused',
    );
    await db.prepare('UPDATE app_settings SET send_paused=0').run();

    // Canary content is cleaned 7 days later through the owner-delete path, within the alerts phase budget.
    await db
      .prepare("UPDATE messages SET received_at='2026-01-01T00:00:00.000Z' WHERE canary_run_id='canary-2026-09-29'")
      .run();
    const groups = await cycle();
    const cleanup = groups.find((group) => group.some((sql) => sql.includes('messages_canary_idx')));
    assert.ok(cleanup.length <= 40, `alerts phase with a canary cleanup used ${cleanup.length} D1 statements`);
    const cleaned = await db
      .prepare('SELECT content_deleted_at,parsed_key,canary_run_id FROM messages WHERE id=?')
      .bind(canary.id)
      .first();
    assert.ok(cleaned.content_deleted_at);
    assert.equal(cleaned.parsed_key, null);
    assert.equal(cleaned.canary_run_id, 'canary-2026-09-29');
    assert.equal((await bucket.list({ prefix: `parsed/${canary.id}/` })).objects.length, 0);
    assert.equal(await bucket.head(`payload/${eventID}.json`), null);
    assert.equal(
      (
        await db
          .prepare('SELECT content_deleted_at FROM messages WHERE canary_run_id=?')
          .bind('canary-2026-09-30')
          .first()
      ).content_deleted_at,
      null,
      'a recent canary is kept',
    );
    assert.deepEqual(
      (await ops('canaryDelivery', 'CanaryDelivery', eventID)).value.state,
      'delivered',
      'the ledger outlives the content',
    );
  },
);

test(
  'workerd Ops: maintenance mode reports down and refuses canaries without writing',
  { timeout: 60000 },
  async (t) => {
    const { ops, counts, db } = await runtime(t, { MAINTENANCE_MODE: 'true' });
    const before = await counts();
    const status = await ops('status', 'OpsStatus');
    assert.equal(status.value.health, 'down');
    assert.equal(status.value.modes.maintenance, true);
    assert.ok(
      status.value.signals.some((signal) => signal.code === 'maintenance_mode' && signal.severity === 'critical'),
    );
    const result = await ops('startCanary', 'StartCanaryResult', { run_id: 'canary-2026-09-29' });
    assert.deepEqual(result.value, { event_id: null, state: 'unavailable', reason: 'maintenance' });
    // Only the run's own idempotency lookup (a queued run keeps its event_id in maintenance).
    assert.equal(result.statements.length, 1);
    assert.match(result.statements[0], /^SELECT event_id FROM deliveries WHERE action_request_id=\?$/);
    assert.equal(
      (
        await ops('setGuard', 'GuardState', {
          level: 'shed',
          reason: 'maintenance_window',
          until: new Date(Date.now() + 3600_000).toISOString(),
        })
      ).value.level,
      'shed',
      'the guard is object storage and may be set during maintenance',
    );
    assert.deepEqual(await counts(), before);
    assert.equal((await db.prepare('SELECT count(*) n FROM deliveries').first()).n, 0);
  },
);

test(
  'workerd Ops: shed defers exactly the three cleanup jobs within their bound and never ingest, parsing or delivery',
  { timeout: 180000 },
  async (t) => {
    const { db, calls, ops, request, receive, forwardTarget, unthrottle, cycle, ranJobs } = await runtime(t);
    await forwardTarget();
    const kept = (groups) =>
      Object.keys(KEPT_SQL).filter((name) => groups.some((group) => group.some((sql) => sql.includes(KEPT_SQL[name]))));
    const all = Object.keys(JOB_SQL);
    // Normal: every job runs (the canary cleanup statement runs even with nothing to do).
    let groups = await cycle();
    assert.deepEqual(ranJobs(groups), all);
    const until = new Date(Date.now() + 30 * 3600_000).toISOString();
    await ops('setGuard', 'GuardState', { level: 'shed', reason: 'd1_reads_high', until });
    // The raw inventory is due again (it normally waits a day between idle scans).
    await db.prepare("DELETE FROM maintenance WHERE id='raw_reconcile_after'").run();
    groups = await cycle();
    assert.deepEqual(ranJobs(groups), [], 'shed defers the three jobs that ran within 48 h');
    assert.deepEqual(kept(groups), Object.keys(KEPT_SQL), 'repair, purge resumption and alert evaluation keep running');

    // Ingest, parsing and delivery (with retries) of real mail and the canary are unaffected.
    await unthrottle();
    await receive();
    const real = await waitFor(
      () =>
        db
          .prepare(
            "SELECT m.parse_state,d.state FROM messages m LEFT JOIN deliveries d ON d.message_id=m.id WHERE m.origin='cloudflare'",
          )
          .first(),
      (row) => row?.state === 'delivered',
      'real mail parsed and delivered while shed',
    );
    assert.equal(real.parse_state, 'ready');
    await unthrottle();
    const canary = await ops('startCanary', 'StartCanaryResult', { run_id: 'canary-under-shed' });
    assert.equal(canary.value.state, 'queued');
    await waitFor(
      () => db.prepare('SELECT state FROM deliveries WHERE event_id=?').bind(canary.value.event_id).first(),
      (row) => row?.state === 'delivered',
      'canary delivered while shed',
    );
    assert.equal(calls.length, 2);
    const status = await ops('status', 'OpsStatus');
    assert.equal(status.value.guard.level, 'shed');
    assert.deepEqual(status.value.guard.deferred, all);

    // Each job's own bound: once its last run is 48 h old it runs, even while the guard is renewed.
    await request('/__probe/sql', {
      method: 'POST',
      body: JSON.stringify({
        sql: 'UPDATE ops_job_runs SET at=? WHERE job IN (?,?)',
        values: [Date.now() - 48 * 3600_000, 'lifecycle_retention', 'canary_cleanup'],
      }),
    });
    groups = await cycle();
    assert.deepEqual(ranJobs(groups), ['lifecycle_retention', 'canary_cleanup']);
    groups = await cycle();
    assert.deepEqual(ranJobs(groups), [], 'and is deferred again after that run');
    // Normal again: everything runs on the next cycle, nothing was rescheduled.
    await ops('setGuard', 'GuardState', { level: 'normal', reason: 'quota_recovered', until: null });
    await db.prepare("DELETE FROM maintenance WHERE id='raw_reconcile_after'").run();
    groups = await cycle();
    assert.deepEqual(ranJobs(groups), all);
  },
);

test(
  'workerd Ops: under a renewed shed guard a whole raw scan and the retention backlog still finish once their bound is reached',
  { timeout: 180000 },
  async (t) => {
    const { db, bucket, ops, request, cycle, ranJobs } = await runtime(t);
    const probe = (sql, values) => request('/__probe/sql', { method: 'POST', body: JSON.stringify({ sql, values }) });
    const lastRun = async (job) => (await probe('SELECT at FROM ops_job_runs WHERE job=?', [job]))[0]?.at ?? null;
    const setRun = (job, at) =>
      probe('INSERT INTO ops_job_runs(job,at) VALUES(?,?) ON CONFLICT(job) DO UPDATE SET at=excluded.at', [job, at]);
    // 250 raw objects that are not message keys: three list pages, and no parse job for any of them.
    for (let i = 0; i < 250; i++) await bucket.put(`raw/!filler-${String(i).padStart(3, '0')}`, 'x');
    // 45 unsettled messages: the retention sweep reads 20 a pass, so it needs three passes to catch up.
    const received = new Date(Date.now() - 3600_000).toISOString();
    await db.batch(
      Array.from({ length: 45 }, (_, i) =>
        db
          .prepare(
            `INSERT INTO messages(id,received_at,last_received_at,envelope_from,envelope_recipient,size_bytes,receive_mode,parse_state)
    VALUES(?,?,?,'a@example.org','b@example.org',1,'archive','failed')`,
          )
          .bind(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, received, received),
      ),
    );
    const jobs = ['raw_reconcile', 'lifecycle_retention'];
    // Each last completed 48 h ago: the bound is reached although the guard stays on.
    const old = Date.now() - 48 * 3600_000;
    for (const job of jobs) await setRun(job, old);
    const ran = [];
    for (let pass = 0; pass < 6; pass++) {
      // The dashboard renews the guard every time; the next raw page is due (its 10 minutes have passed).
      await ops('setGuard', 'GuardState', {
        level: 'shed',
        reason: 'd1_reads_high',
        until: new Date(Date.now() + 30 * 3600_000 + pass * 1000).toISOString(),
      });
      await db.prepare("DELETE FROM maintenance WHERE id='raw_reconcile_after'").run();
      ran.push(ranJobs(await cycle()).filter((job) => jobs.includes(job)));
      if (pass === 0) {
        assert.equal(await lastRun('raw_reconcile'), old, 'one page is not a run of the job');
        assert.equal(await lastRun('lifecycle_retention'), old, 'a pass that left a backlog is not a run of the job');
        // Even a recent complete pass does not hold back the rest of a pass in progress.
        await setRun('raw_reconcile', Date.now());
      }
    }
    assert.deepEqual(
      ran,
      [jobs, jobs, jobs, [], [], []],
      'every page and every batch until caught up, then deferred again',
    );
    assert.equal(
      (await db.prepare("SELECT value FROM maintenance WHERE id='raw_reconcile_cursor'").first()).value,
      '',
      'the scan reached the end of the bucket',
    );
    assert.equal(
      (
        await db
          .prepare('SELECT count(*) n FROM messages WHERE retention_started_at IS NULL AND resolved_at IS NULL')
          .first()
      ).n,
      45,
    );
    assert.equal(
      (await db.prepare("SELECT value FROM maintenance WHERE id='retention_sweep_cursor'").first()).value,
      '',
      'the sweep caught up',
    );
    for (const job of jobs) assert.ok((await lastRun(job)) > Date.now() - 600_000, `${job} recorded its complete run`);
  },
);
