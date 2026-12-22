// retry_failed_deliveries (ops-retry.ts) on real SQLite running the production migrations (native-env.mjs TestD1):
// which failed deliveries qualify, the one read before a run, the bounded pass and its plan, the owner's retry it
// repeats, the signal it causes, and its path through the coordinator's /ops/runs with the real ledger, job table and
// snapshot lease.
// native-ops-runtime.test.mjs sends a retried event again in workerd. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { parse } from 'smol-toml';
import { endpoint, environment, message, session } from './native-env.mjs';
import { idOf, sendMessage } from './owner-api.mjs';
import { alertSignals, alertSnapshot } from '../src/alerts.ts';
import { ROUTE_BLOCK_COOLDOWN_MS, ROUTE_BLOCK_MAX_RECHECKS, runJob } from '../src/pipeline.ts';
import { changeDelivery, RETRY_ONCE_SET, RETRY_WINDOW_MS } from '../src/api-deliveries.ts';
import { MAX_RETRIES_PER_RUN } from '../src/ops-catalog.ts';
import {
  ELIGIBLE_SQL,
  RETRY_SQL,
  RETRY_TARGET_SQL,
  RETRYABLE_ERRORS,
  RETRYABLE_STATUS_GLOBS,
  retryFailedDeliveries,
  retryTarget,
} from '../src/ops-retry.ts';
import { MailCoordinator } from '../src/coordinator.ts';

const NOW = Date.now();
const SECOND = 1000,
  HOUR = 3600_000,
  DAY = 24 * HOUR;
const iso = (offset) => new Date(NOW + offset).toISOString();
const OWNER = 'owner@example.org';

/** Mail Hero's D1 (environment(): TestD1 with every migration, and a coordinator stub that records jobs), forwarding to
 * target `e1` (current revision `r1`; `r0` is the revision it had before), beside a second target `e2`. */
function world() {
  const env = environment(),
    sql = env.DB.sqlite;
  const ids = {
    e1: crypto.randomUUID(),
    e2: crypto.randomUUID(),
    r0: crypto.randomUUID(),
    r1: crypto.randomUUID(),
    r2: crypto.randomUUID(),
  };
  const stamp = iso(-30 * DAY);
  for (const [endpoint, current] of [
    [ids.e1, ids.r1],
    [ids.e2, ids.r2],
  ]) {
    sql
      .prepare('INSERT INTO webhook_endpoints(id,label,current_revision_id,created_at,updated_at) VALUES(?,?,?,?,?)')
      .run(endpoint, 'Consumer', current, stamp, stamp);
  }
  for (const [revision, endpoint, number] of [
    [ids.r0, ids.e1, 1],
    [ids.r1, ids.e1, 2],
    [ids.r2, ids.e2, 1],
  ]) {
    sql
      .prepare(
        `INSERT INTO endpoint_revisions(id,endpoint_id,revision,url,auth_type,credential_ciphertext,created_at) VALUES(?,?,?,?,'bearer','synthetic-ciphertext',?)`,
      )
      .run(revision, endpoint, number, 'https://consumer.example.org/hooks/mail', stamp);
  }
  sql.prepare("UPDATE app_settings SET mode='forward',current_endpoint_id=? WHERE id=1").run(ids.e1);
  let received = 0;
  /** A parsed message of real mail (fields override), received a little later than the previous one. */
  const mail = (fields = {}) => {
    const id = crypto.randomUUID(),
      at = fields.received_at ?? iso(-2 * DAY + ++received * SECOND);
    const row = {
      origin: 'cloudflare',
      parse_state: 'ready',
      content_deleted_at: null,
      retention_started_at: null,
      needs_review: 0,
      policy_error: null,
      ...fields,
    };
    sql
      .prepare(
        `INSERT INTO messages(id,origin,received_at,last_received_at,envelope_from,envelope_recipient,size_bytes,receive_mode,endpoint_revision_id,
      parse_state,content_deleted_at,retention_started_at,needs_review,policy_error) VALUES(?,?,?,?,'synthetic@example.org','inbox@mail.example.org',10,'forward',?,?,?,?,?,?)`,
      )
      .run(
        id,
        row.origin,
        at,
        at,
        ids.r1,
        row.parse_state,
        row.content_deleted_at,
        row.retention_started_at,
        row.needs_review,
        row.policy_error,
      );
    return id;
  };
  /** An event of message `messageID` (fields override): failed for a retryable reason on the current revision. */
  const event = (messageID, fields = {}) => {
    const id = crypto.randomUUID();
    const row = {
      generation: 1,
      revision: ids.r1,
      state: 'failed',
      last_error: 'retry_window_expired',
      created_at: iso(-DAY),
      payload: true,
      ...fields,
    };
    sql
      .prepare(
        `INSERT INTO deliveries(event_id,message_id,endpoint_revision_id,generation,payload_key,payload_sha256,payload_size_bytes,state,retry_mode,
      attempt_count,next_attempt_at,created_at,delivered_at,last_error) VALUES(?,?,?,?,?,'synthetic-sha256',10,?,'auto',3,?,?,?,?)`,
      )
      .run(
        id,
        messageID,
        row.revision,
        row.generation,
        row.payload ? `payload/${id}.json` : null,
        row.state,
        row.created_at,
        row.created_at,
        row.state === 'delivered' ? row.created_at : null,
        row.state === 'delivered' ? null : row.last_error,
      );
    return id;
  };
  /** One failed event of a new message. */
  const failed = (fields = {}, message = {}) => event(mail(message), fields);
  const row = (id) => ({ ...sql.prepare('SELECT * FROM deliveries WHERE event_id=?').get(id) });
  return { env, sql, ids, mail, event, failed, row };
}
const sorted = (values) => [...values].sort();

test('the statements read and write ids, states, codes and times only: never content, addresses, URLs or credentials', () => {
  for (const sql of [ELIGIBLE_SQL, RETRY_TARGET_SQL, RETRY_SQL]) {
    for (const column of [
      'subject',
      'from_text',
      'search_text',
      'envelope',
      'url',
      'credential',
      'response_preview',
      'parsed_key',
      'raw_key',
      'auth_type',
    ]) {
      assert.ok(!sql.includes(column), `${column} in ${sql}`);
    }
  }
  assert.ok(RETRY_SQL.includes(`SET ${RETRY_ONCE_SET} WHERE`), "the owner's retry, exactly");
  assert.equal(RETRY_WINDOW_MS, 30 * DAY);
  // D1 refuses a LIKE/GLOB pattern over 50 bytes, which local SQLite accepts.
  for (const glob of RETRYABLE_STATUS_GLOBS) assert.ok(Buffer.byteLength(glob) <= 50, glob);
  assert.equal((RETRY_SQL.match(/\?/g) ?? []).length, 4, "four binds, far below D1's 100");
});

test("which failed deliveries a retry may fix: real mail's last event to the current target, recent, failed for a reason a retry may fix", async () => {
  const w = world();
  const yes = {},
    no = {};
  for (const code of [...RETRYABLE_ERRORS, 'http_500', 'http_503', 'http_599', 'http_302', 'http_307'])
    yes[code] = w.failed({ last_error: code });
  yes.window_edge = w.failed({ created_at: iso(-RETRY_WINDOW_MS) });
  // Structural, authentication and policy failures, and codes no retry fixes.
  for (const code of [
    'http_400',
    'http_401',
    'http_403',
    'http_409',
    'http_410',
    'http_413',
    'http_422',
    'payload_integrity',
    'credential_or_target_invalid',
    'service_auth_invalid',
    'message_needs_review',
    'invalid_payload',
    'cancelled_by_owner',
    'content_deleted',
    'state_changed',
    'http_5',
    'http_50x',
    'http_600',
    'retry_window_expired_',
  ])
    no[code] = w.failed({ last_error: code });
  no.null_error = w.failed({ last_error: null });
  no.old = w.failed({ created_at: iso(-RETRY_WINDOW_MS - 1) });
  no.no_payload = w.failed({ payload: false });
  for (const state of ['pending', 'retry_wait', 'sending', 'delivered', 'cancelled'])
    no[`state_${state}`] = w.failed({ state });
  // The message: not real mail, deleted, its retention clock started, not parsed, a policy error, review needed.
  no.synthetic = w.failed({}, { origin: 'synthetic_test' });
  no.deleted = w.failed({}, { content_deleted_at: iso(-HOUR) });
  no.retention_started = w.failed({}, { retention_started_at: iso(-HOUR) });
  no.reparsing = w.failed({}, { parse_state: 'pending' });
  no.policy_error = w.failed({}, { policy_error: 'policy_unavailable' });
  no.needs_review = w.failed({}, { needs_review: 1 });
  // Another target's events, and the default target's superseded revision.
  no.other_target = w.failed({ revision: w.ids.r2 });
  no.superseded_revision = w.failed({ revision: w.ids.r0 });
  // A message's events: only its last one, and only when nothing of it was delivered or is in flight.
  let message = w.mail();
  no.replayed_after_delivery_old = w.event(message, { state: 'delivered' });
  no.failed_after_delivery = w.event(message, { generation: 2 });
  message = w.mail();
  no.older_of_two = w.event(message);
  no.newer_in_flight = w.event(message, { generation: 2, state: 'retry_wait' });
  message = w.mail();
  no.older_retryable = w.event(message);
  no.newer_structural = w.event(message, { generation: 2, last_error: 'http_400' });
  message = w.mail();
  no.older_structural = w.event(message, { last_error: 'http_400' });
  yes.newer_retryable = w.event(message, { generation: 2 });
  message = w.mail();
  no.cancelled_older = w.event(message, { state: 'cancelled', last_error: 'cancelled_by_owner' });
  yes.after_cancelled = w.event(message, { generation: 2 });

  assert.ok(Object.keys(yes).length <= MAX_RETRIES_PER_RUN, 'one pass covers them all');
  const before = new Map([...Object.values(yes), ...Object.values(no)].map((id) => [id, w.row(id)]));
  assert.equal((await retryTarget(w.env, NOW)).eligible, true);
  const retried = await retryFailedDeliveries(w.env, NOW);
  const names = Object.fromEntries([...Object.entries(yes), ...Object.entries(no)].map(([name, id]) => [id, name]));
  assert.deepEqual(sorted(retried.map((id) => names[id])), sorted(Object.keys(yes)));
  for (const id of Object.values(yes)) {
    // The owner's retry: one attempt due now, the same event ID, frozen payload and revision, nothing else touched.
    assert.deepEqual(
      w.row(id),
      { ...before.get(id), state: 'pending', retry_mode: 'once', next_attempt_at: iso(0), last_error: null },
      names[id],
    );
  }
  for (const id of Object.values(no)) assert.deepEqual(w.row(id), before.get(id), `${names[id]} is left as it was`);
  assert.deepEqual(await retryFailedDeliveries(w.env, NOW), [], 'nothing is left to retry: the pass is idempotent');
  assert.equal((await retryTarget(w.env, NOW)).eligible, false);
});

test('the set is a subset of the mail delivery_failed counts: mail whose last event is left for the owner keeps the count', async () => {
  const w = world();
  // An older event failed for a retryable reason; the last one the owner cancelled, or a structural error failed.
  let message = w.mail();
  w.event(message);
  w.event(message, { generation: 2, state: 'cancelled', last_error: 'cancelled_by_owner' });
  message = w.mail();
  w.event(message);
  w.event(message, { generation: 2, last_error: 'http_400' });
  assert.equal((await alertSnapshot(w.env, NOW)).delivery_failed, 2);
  assert.equal((await retryTarget(w.env, NOW)).eligible, false, 'a run answers nothing_to_retry');
});

test('the default target decides: forward mode, sending not paused, the target live, its revision unblocked or due for a recheck', async () => {
  const cases = [
    ['archive mode', "UPDATE app_settings SET mode='archive'", { forwarding: false }],
    ['owner pause', 'UPDATE app_settings SET send_paused=1', { sendPaused: true }],
    ['target paused', 'UPDATE webhook_endpoints SET paused=1', { endpointPaused: true }],
    ['target archived', `UPDATE webhook_endpoints SET archived_at='${iso(-HOUR)}'`, { endpointPaused: true }],
    ['blocked for the owner', "UPDATE endpoint_revisions SET blocked_reason='http_401'", { endpointBlocked: true }],
    [
      'blocked until a recheck',
      `UPDATE endpoint_revisions SET blocked_reason='http_404',blocked_until='${iso(HOUR)}'`,
      { endpointBlocked: true },
    ],
  ];
  for (const [label, statement, facts] of cases) {
    const w = world();
    const id = w.failed();
    w.sql.exec(statement);
    assert.deepEqual(
      await retryTarget(w.env, NOW),
      { sendPaused: false, forwarding: true, endpointPaused: false, endpointBlocked: false, eligible: false, ...facts },
      label,
    );
    assert.deepEqual(await retryFailedDeliveries(w.env, NOW), [], `${label}: nothing is set pending`);
    assert.equal(w.row(id).state, 'failed');
  }
  // A recheck that is due is sendable, as the scheduler sees it: the retry is that recheck.
  const due = world();
  const id = due.failed({ last_error: 'http_404' });
  due.sql.exec(
    `UPDATE endpoint_revisions SET blocked_reason='http_404',blocked_until='${iso(-SECOND)}',blocked_rechecks=2`,
  );
  assert.deepEqual(await retryTarget(due.env, NOW), {
    sendPaused: false,
    forwarding: true,
    endpointPaused: false,
    endpointBlocked: false,
    eligible: true,
  });
  assert.deepEqual(await retryFailedDeliveries(due.env, NOW), [id]);
  // A blocked superseded revision does not block the current one.
  const old = world();
  const current = old.failed();
  old.sql.prepare("UPDATE endpoint_revisions SET blocked_reason='http_401' WHERE id=?").run(old.ids.r0);
  assert.equal((await retryTarget(old.env, NOW)).endpointBlocked, false);
  assert.deepEqual(await retryFailedDeliveries(old.env, NOW), [current]);
  // No default target at all.
  const none = world();
  none.sql.exec("UPDATE app_settings SET mode='archive',current_endpoint_id=NULL");
  assert.deepEqual(await retryTarget(none.env, NOW), {
    sendPaused: false,
    forwarding: false,
    endpointPaused: false,
    endpointBlocked: false,
    eligible: false,
  });
});

test('a pass sets at most MAX_RETRIES_PER_RUN pending, the next attempt due first, then the oldest mail, in one statement', async () => {
  const w = world();
  const ids = Array.from({ length: MAX_RETRIES_PER_RUN + 5 }, () => w.failed());
  // Received in this order, all due at the same time; created newest first, so the order is the mail's, not the events'.
  for (const [index, id] of ids.entries())
    w.sql.prepare('UPDATE deliveries SET created_at=? WHERE event_id=?').run(iso(-HOUR - index * SECOND), id);
  const statements = [];
  const prepare = w.env.DB.prepare.bind(w.env.DB);
  w.env.DB.prepare = (sql) => {
    statements.push(sql);
    return prepare(sql);
  };
  const first = await retryFailedDeliveries(w.env, NOW);
  assert.deepEqual(statements, [RETRY_SQL], 'one statement');
  assert.equal(first.length, MAX_RETRIES_PER_RUN);
  assert.deepEqual(sorted(first), sorted(ids.slice(0, MAX_RETRIES_PER_RUN)));
  assert.deepEqual(
    sorted(await retryFailedDeliveries(w.env, NOW)),
    sorted(ids.slice(MAX_RETRIES_PER_RUN)),
    'the next run takes the rest',
  );
  // The attempt that fell due first goes first, whatever the mail's age (the fixture's next attempt is its creation).
  const order = world();
  const olderMail = order.failed({ created_at: iso(-2 * DAY) }),
    dueFirst = order.failed({ created_at: iso(-3 * DAY) });
  assert.deepEqual(
    order.sql
      .prepare(ELIGIBLE_SQL)
      .all(iso(0), iso(-RETRY_WINDOW_MS))
      .map((row) => row.event_id),
    [dueFirst, olderMail],
  );
  // The plan: the one scan is of unsettled mail through its partial index, sorted once for the order; each message's
  // events are searched by message, and the rows to set by event ID. runOp's read stops at the first qualifying one.
  const plan = w.sql
    .prepare(`EXPLAIN QUERY PLAN ${RETRY_SQL}`)
    .all(iso(0), iso(0), iso(-RETRY_WINDOW_MS), MAX_RETRIES_PER_RUN)
    .map((row) => row.detail);
  const text = plan.join('\n');
  assert.deepEqual(
    plan.filter((line) => /^SCAN /.test(line)).map((line) => line.replace('COVERING ', '')),
    ['SCAN m USING INDEX messages_unsettled_idx'],
    text,
  );
  assert.ok(
    plan.some((line) =>
      /^SEARCH deliveries USING (COVERING )?INDEX sqlite_autoindex_deliveries_1 \(event_id=\?\)$/.test(line),
    ),
    text,
  );
  assert.ok(
    plan.some((line) => /^SEARCH d USING (COVERING )?INDEX \S+ \(message_id=\?/.test(line)),
    text,
  );
  assert.deepEqual(
    plan.filter((line) => /TEMP B-TREE/.test(line)),
    ['USE TEMP B-TREE FOR ORDER BY'],
    text,
  );
  const read = w.sql
    .prepare(`EXPLAIN QUERY PLAN ${RETRY_TARGET_SQL}`)
    .all(iso(0), iso(-RETRY_WINDOW_MS))
    .map((row) => row.detail);
  assert.deepEqual(
    read.filter((line) => /^SCAN /.test(line)).map((line) => line.replace('COVERING ', '')),
    ['SCAN m USING INDEX messages_unsettled_idx'],
    read.join('\n'),
  );
  assert.ok(!read.some((line) => /TEMP B-TREE/.test(line)), read.join('\n'));
});

test('the batch rotates: events a run retried that fail again go behind those not retried yet', async () => {
  const w = world();
  const ids = Array.from({ length: MAX_RETRIES_PER_RUN + 5 }, () => w.failed({ last_error: 'http_503' }));
  const first = await retryFailedDeliveries(w.env, NOW);
  assert.deepEqual(sorted(first), sorted(ids.slice(0, MAX_RETRIES_PER_RUN)), 'the oldest mail first, all due alike');
  // deliverJob's answer to a single attempt that fails again (pipeline.ts): failed, its next attempt after its backoff.
  const failAgain = (eventIDs, at) => {
    for (const id of eventIDs) {
      w.sql
        .prepare(
          "UPDATE deliveries SET state='failed',last_error='http_500',attempt_count=attempt_count+1,next_attempt_at=? WHERE event_id=?",
        )
        .run(iso(at + 6 * HOUR), id);
    }
  };
  failAgain(first, 0);
  const second = await retryFailedDeliveries(w.env, NOW + 6 * HOUR);
  assert.equal(second.length, MAX_RETRIES_PER_RUN);
  for (const id of ids.slice(MAX_RETRIES_PER_RUN))
    assert.ok(second.includes(id), 'the events the first run left are taken now');
  failAgain(second, 6 * HOUR);
  const third = await retryFailedDeliveries(w.env, NOW + 12 * HOUR);
  for (const id of first.filter((id) => !second.includes(id)))
    assert.ok(third.includes(id), 'then those retried longest ago');
  assert.equal(new Set([...first, ...second, ...third]).size, ids.length, 'every event gets its turn');
});

/** Mail Hero with a real default target (its credential encrypted) for deliverJob (pipeline.ts): `failed()` sends new
 * mail to it and leaves the event failed after its automatic attempts, `attempt(id, status)` runs the event's job with
 * the consumer answering `status`. */
async function pipeline(t) {
  const env = environment(),
    api = await session(env),
    target = await endpoint(api);
  await env.DB.prepare("UPDATE app_settings SET mode='forward',current_endpoint_id=? WHERE id=1").bind(target.id).run();
  const failed = async () => {
    const sent = await sendMessage(api, await message(env), target.id);
    assert.equal(sent.status, 200, JSON.stringify(sent.data));
    const id = idOf(sent.data.delivery.name);
    await env.DB.prepare("UPDATE deliveries SET state='failed',last_error='http_503',attempt_count=48 WHERE event_id=?")
      .bind(id)
      .run();
    return id;
  };
  const attempt = async (id, status) => {
    // Only the persisted pacing clocks move; the backoff and the cooldowns are production's.
    await env.DB.batch([
      env.DB.prepare('UPDATE webhook_endpoints SET next_send_at=NULL'),
      env.DB.prepare('UPDATE app_settings SET next_send_at=NULL'),
    ]);
    let calls = 0;
    const fetch = t.mock.method(globalThis, 'fetch', async () => {
      calls++;
      return new Response(null, { status });
    });
    try {
      return { next: await runJob(env, { type: 'deliver', eventID: id }), calls };
    } finally {
      fetch.mock.restore();
    }
  };
  const row = (id) => env.DB.prepare('SELECT * FROM deliveries WHERE event_id=?').bind(id).first();
  const revision = () =>
    env.DB.prepare('SELECT * FROM endpoint_revisions WHERE id=?').bind(target.current_revision_id).first();
  const eligible = (time) =>
    env.DB.sqlite
      .prepare(ELIGIBLE_SQL)
      .all(new Date(time).toISOString(), new Date(time - RETRY_WINDOW_MS).toISOString())
      .map((r) => r.event_id);
  return { env, api, target, failed, attempt, row, revision, eligible };
}

test("deliverJob's answer to a retried event that fails again: failed, its next attempt after its backoff, behind the others", async (t) => {
  const p = await pipeline(t);
  const again = await p.failed();
  assert.deepEqual(await retryFailedDeliveries(p.env, Date.now()), [again]);
  const answer = await p.attempt(again, 503);
  assert.deepEqual([answer.calls, answer.next], [1, null], 'one attempt, then over');
  const after = await p.row(again);
  assert.deepEqual(
    [after.state, after.retry_mode, after.last_error, after.attempt_count],
    ['failed', 'once', 'http_503', 49],
  );
  assert.ok(Date.parse(after.next_attempt_at) > Date.now() + 4 * HOUR, 'its next attempt is after its backoff');
  // Newer mail failed and not retried yet goes first.
  const waiting = await p.failed();
  assert.deepEqual(p.eligible(Date.now()), [waiting, again]);
});

test("a route answer to a retried event blocks the default target at once until its recheck, as the owner's retry does", async (t) => {
  const p = await pipeline(t);
  const id = await p.failed();
  assert.deepEqual(await retryFailedDeliveries(p.env, Date.now()), [id]);
  // A single attempt has no route grace (pipeline.ts): a 404, 405 or redirect blocks the revision for its recheck.
  const answer = await p.attempt(id, 405);
  assert.deepEqual([answer.calls, answer.next, (await p.row(id)).state], [1, null, 'failed']);
  const blocked = await p.revision();
  assert.deepEqual([blocked.blocked_reason, blocked.blocked_rechecks], ['http_405', 1]);
  const until = Date.parse(blocked.blocked_until);
  assert.ok(Math.abs(until - Date.now() - ROUTE_BLOCK_COOLDOWN_MS) < 60_000, 'six hours, then the automatic recheck');
  // New mail to the target waits for the recheck, and the operation refuses until then.
  const sent = await sendMessage(p.api, await message(p.env), p.target.id);
  const later = idOf(sent.data.delivery.name),
    held = await p.attempt(later, 204);
  assert.deepEqual([held.calls, held.next, (await p.row(later)).state], [0, until, 'pending']);
  assert.equal((await retryTarget(p.env, Date.now())).endpointBlocked, true);
});

test("a run never takes a revision's last automatic recheck, so a route answer to it blocks for one cooldown", async (t) => {
  // Due for its last recheck: a route answer there would block the revision until the owner lifts it (pipeline.ts).
  // That recheck stays with the automatic events and the owner: the run is refused as blocked and sets nothing.
  const last = world();
  const left = last.failed({ last_error: 'http_404' });
  last.sql.exec(
    `UPDATE endpoint_revisions SET blocked_reason='http_404',blocked_until='${iso(-SECOND)}',blocked_rechecks=${ROUTE_BLOCK_MAX_RECHECKS}`,
  );
  assert.deepEqual(await retryTarget(last.env, NOW), {
    sendPaused: false,
    forwarding: true,
    endpointPaused: false,
    endpointBlocked: true,
    eligible: false,
  });
  assert.deepEqual(await retryFailedDeliveries(last.env, NOW), []);
  assert.equal(last.row(left).state, 'failed');
  // One recheck before it, the retry is that recheck: a 404 blocks the revision for one more cooldown, and the
  // recheck after it is the last one, which the operation leaves.
  const p = await pipeline(t);
  const id = await p.failed();
  await p.env.DB.prepare(
    "UPDATE endpoint_revisions SET blocked_reason='http_404',blocked_until=?,blocked_rechecks=? WHERE id=?",
  )
    .bind(new Date(Date.now() - SECOND).toISOString(), ROUTE_BLOCK_MAX_RECHECKS - 1, p.target.current_revision_id)
    .run();
  assert.equal((await retryTarget(p.env, Date.now())).endpointBlocked, false);
  assert.deepEqual(await retryFailedDeliveries(p.env, Date.now()), [id]);
  const answer = await p.attempt(id, 404);
  assert.deepEqual(
    [answer.calls, answer.next, (await p.row(id)).state, (await p.row(id)).last_error],
    [1, null, 'failed', 'http_404'],
  );
  const blocked = await p.revision();
  assert.deepEqual([blocked.blocked_reason, blocked.blocked_rechecks], ['http_404', ROUTE_BLOCK_MAX_RECHECKS]);
  const until = Date.parse(blocked.blocked_until);
  assert.ok(Math.abs(until - Date.now() - ROUTE_BLOCK_COOLDOWN_MS) < 60_000, 'six hours, not until the owner lifts it');
  assert.deepEqual(
    await retryTarget(p.env, until + SECOND),
    { sendPaused: false, forwarding: true, endpointPaused: false, endpointBlocked: true, eligible: false },
    "once due, the last recheck is not the operation's",
  );
});

test("the operation repeats the owner's retry: the same row as changeDelivery leaves, no new event", async () => {
  const w = world();
  const owner = w.failed({ last_error: 'http_503' }),
    op = w.failed({ last_error: 'http_503' });
  await changeDelivery(w.env, OWNER, owner, 'retry', crypto.randomUUID());
  assert.deepEqual(await retryFailedDeliveries(w.env, Date.parse(w.row(owner).next_attempt_at)), [op]);
  const pick = (row) => ({
    state: row.state,
    retry_mode: row.retry_mode,
    last_error: row.last_error,
    next_attempt_at: row.next_attempt_at,
    attempt_count: row.attempt_count,
    generation: row.generation,
    endpoint_revision_id: row.endpoint_revision_id,
    payload_sha256: row.payload_sha256,
  });
  assert.deepEqual(pick(w.row(op)), pick(w.row(owner)));
  assert.equal(w.row(op).payload_key, `payload/${op}.json`);
  assert.equal(w.sql.prepare('SELECT count(*) n FROM deliveries').get().n, 2, 'no event was created');
  assert.equal(
    w.sql.prepare('SELECT deliveries_failed n FROM app_counters').get().n,
    0,
    'the overview counters follow',
  );
});

test('a retried event keeps its creation time: pending_stale holds while it waits, a signal the operation declares', async () => {
  const w = world();
  // Failed after its automatic window (seven days): an eligible event is old almost by construction.
  const id = w.failed({ last_error: 'http_503', created_at: iso(-8 * DAY) });
  const active = async () =>
    alertSignals(await alertSnapshot(w.env, NOW), NOW)
      .filter((signal) => signal.active)
      .map((signal) => signal.code);
  assert.deepEqual(await active(), ['delivery_failed']);
  assert.deepEqual(await retryFailedDeliveries(w.env, NOW), [id]);
  assert.equal(w.row(id).created_at, iso(-8 * DAY), 'the same event, created when it was');
  assert.deepEqual(await active(), ['pending_stale'], 'the run itself turns it on, until the event is sent');
  const manifest = parse(readFileSync(new URL('../../app.toml', import.meta.url), 'utf8'));
  const declared = manifest.operations
    .find((op) => op.id === 'retry_failed_deliveries')
    .expected_signals.map((signal) => ({ ...signal }));
  assert.deepEqual(
    declared,
    [{ source: 'mail-hero', code: 'pending_stale' }],
    'app.toml declares it: the signal belongs to the run (docs/service-catalog.md)',
  );
});

/** MailCoordinator on a SQLite Durable Object storage, with `w`'s D1; `hold` makes the pass's statement wait. */
function coordinator(w) {
  const db = new DatabaseSync(':memory:');
  let alarm = null;
  const kept = new Map();
  const storage = {
    kv: { get: (key) => kept.get(key), put: (key, value) => kept.set(key, value) },
    sql: {
      exec(sql, ...values) {
        const query = db.prepare(sql),
          rows = query.columns().length ? query.all(...values) : (query.run(...values), []);
        return { toArray: () => rows, one: () => rows[0] };
      },
    },
    transactionSync(callback) {
      db.exec('BEGIN');
      try {
        const value = callback();
        db.exec('COMMIT');
        return value;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    setAlarm: async (value) => {
      alarm = value;
    },
    getAlarm: async () => alarm,
  };
  const gate = { held: false, release: null };
  const prepare = w.env.DB.prepare.bind(w.env.DB);
  const DB = {
    ...w.env.DB,
    sqlite: w.env.DB.sqlite,
    batch: w.env.DB.batch.bind(w.env.DB),
    prepare(sql) {
      const statement = prepare(sql);
      if (sql !== RETRY_SQL || !gate.held) return statement;
      return {
        bind: (...values) => ({
          all: () =>
            new Promise((resolve) => {
              gate.release = () => resolve(statement.bind(...values).all());
            }),
        }),
      };
    },
  };
  const object = new MailCoordinator({ storage }, { ...w.env, DB, COORDINATOR: undefined });
  const call = async (path, value) => {
    const response = await object.fetch(
      new Request(`https://coordinator${path}`, {
        method: value === undefined ? 'GET' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: value === undefined ? undefined : JSON.stringify(value),
      }),
    );
    return { status: response.status, body: response.status === 200 ? await response.json() : null };
  };
  const jobs = () =>
    db
      .prepare("SELECT id FROM jobs WHERE id LIKE 'deliver:%' ORDER BY id")
      .all()
      .map((row) => row.id.slice('deliver:'.length));
  return {
    db,
    call,
    jobs,
    gate,
    get alarm() {
      return alarm;
    },
  };
}
const input = (fields = {}) => ({
  run_id: 'op-2026-11-28-3f9c1a2b',
  op: 'retry_failed_deliveries',
  target: null,
  until: null,
  reason: 'delivery_failed',
  via: 'agent',
  ...fields,
});

test('coordinator: runOp retries and schedules each event at once; getOpRun reads the ledger; refusals write nothing', async () => {
  const w = world();
  const ids = [w.failed(), w.failed({ last_error: 'http_502' })],
    structural = w.failed({ last_error: 'http_422' });
  const c = coordinator(w);
  const run = await c.call('/ops/runs', input());
  assert.equal(run.status, 200);
  assert.deepEqual([run.body.state, run.body.code, run.body.counters], ['succeeded', null, { retried: 2 }]);
  assert.deepEqual(c.jobs(), sorted(ids), 'a delivery job per retried event');
  assert.ok(c.alarm <= Date.now() + 1000, 'the Alarm is armed for them');
  assert.equal(w.row(structural).state, 'failed');
  assert.deepEqual((await c.call(`/ops/run?run_id=${input().run_id}`)).body, run.body);
  assert.deepEqual((await c.call('/ops/runs', input())).body, run.body, 'idempotent');
  const second = await c.call('/ops/runs', input({ run_id: 'op-2026-11-28-00000002' }));
  assert.deepEqual([second.body.state, second.body.code], ['refused', 'nothing_to_retry']);
  // A snapshot holding the write lease: refused before any read.
  w.failed();
  c.db.prepare('INSERT OR REPLACE INTO backup_control VALUES(1,?)').run(
    JSON.stringify({
      id: crypto.randomUUID(),
      state: 'draining',
      created_at: new Date().toISOString(),
      expires_at: Date.now() + HOUR,
      cut_seq: null,
      cut_at: null,
      policy: null,
      objects_done: false,
      object_cursor: null,
      executor: 'external',
    }),
  );
  const held = await c.call('/ops/runs', input({ run_id: 'op-2026-11-28-00000003' }));
  assert.deepEqual([held.body.state, held.body.code], ['refused', 'backup_active']);
  assert.equal(c.jobs().length, 2);
  // Maintenance and the deployment's hold on sending refuse too, before any D1 statement.
  for (const [env, code] of [
    [{ MAINTENANCE_MODE: 'true' }, 'maintenance'],
    [{ FORCE_SEND_PAUSED: 'true' }, 'force_send_paused'],
    [{ FORCE_SEND_PAUSED: '1' }, 'force_send_paused'],
  ]) {
    const other = world();
    other.failed();
    other.env.DB.prepare = () => {
      throw new Error('no D1 statement expected');
    };
    Object.assign(other.env, env);
    const refused = await coordinator(other).call('/ops/runs', input());
    assert.deepEqual([refused.body.state, refused.body.code], ['refused', code], code);
  }
});

test("coordinator: a snapshot's cut waits while a pass writes, and a pass never starts during one", async () => {
  const w = world();
  const id = w.failed();
  const c = coordinator(w);
  c.gate.held = true;
  const pending = c.call('/ops/runs', input());
  while (!c.gate.release) await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await c.call(`/ops/run?run_id=${input().run_id}`)).body.state, 'running');
  // An external snapshot starts while the statement is in flight: it drains, and does not cut until the pass ends.
  c.db.prepare('INSERT OR REPLACE INTO backup_control VALUES(1,?)').run(
    JSON.stringify({
      id: crypto.randomUUID(),
      state: 'draining',
      created_at: new Date().toISOString(),
      expires_at: Date.now() + HOUR,
      cut_seq: null,
      cut_at: null,
      policy: null,
      objects_done: false,
      object_cursor: null,
      executor: 'external',
    }),
  );
  assert.equal((await c.call('/backup/status')).body.state, 'draining');
  c.gate.release();
  const run = await pending;
  assert.deepEqual([run.body.state, run.body.counters], ['succeeded', { retried: 1 }]);
  assert.deepEqual(c.jobs(), [id]);
  assert.equal((await c.call('/backup/status')).body.state, 'ready', 'the cut follows once the pass ended');
});
