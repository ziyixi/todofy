// The shed guard in workerd (native-ops-runtime-harness.mjs): it defers exactly the three cleanup jobs within their
// bound and never ingest, parsing or delivery. Split from native-ops-runtime.test.mjs so the files run side by side.
// All mail, addresses and credentials are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JOB_SQL, KEPT_SQL, runtime, waitFor } from './native-ops-runtime-harness.mjs';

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
