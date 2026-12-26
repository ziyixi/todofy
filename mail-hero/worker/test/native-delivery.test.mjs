// The delivery job's failure modes on the production schema: what a consumer's lost connection, hang, Retry-After, a
// lost result, a changed payload and the retry window do to one event. The consumer is a mocked fetch; every retry must
// keep the event's ID and its frozen bytes. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { idOf, sendMessage } from './owner-api.mjs';
import { endpoint, environment, message, session } from './native-env.mjs';
import { runJob } from '../src/pipeline.ts';

const DAY = 86_400_000;

/** An owner's send of a parsed synthetic message to a new target: the target and the event's ID. */
async function queued() {
  const env = environment(),
    api = await session(env),
    target = await endpoint(api);
  const sent = await sendMessage(api, await message(env), target.id);
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  return { env, target, eventID: idOf(sent.data.delivery.name) };
}
const deliveryRow = (env, id) => env.DB.prepare('SELECT * FROM deliveries WHERE event_id=?').bind(id).first();
/** One run of the event's delivery job. Advances only persisted pacing clocks (and, with `due`, the event's own next
 * attempt); production backoff stays intact. `consumer` is an HTTP status, or a function of the request that answers a
 * Response or throws, as a lost connection does. */
async function attempt(t, env, eventID, consumer, { due = true } = {}) {
  const statements = [
    env.DB.prepare('UPDATE webhook_endpoints SET next_send_at=NULL'),
    env.DB.prepare('UPDATE app_settings SET next_send_at=NULL'),
  ];
  if (due)
    statements.push(
      env.DB.prepare("UPDATE deliveries SET next_attempt_at='2000-01-01T00:00:00.000Z' WHERE event_id=?").bind(eventID),
    );
  await env.DB.batch(statements);
  let calls = 0;
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls++;
    return typeof consumer === 'function' ? consumer(url, init) : new Response(null, { status: consumer });
  });
  try {
    const next = await runJob(env, { type: 'deliver', eventID });
    const outcome = (
      await env.DB.prepare('SELECT outcome FROM delivery_attempts WHERE event_id=? ORDER BY attempt_no DESC LIMIT 1')
        .bind(eventID)
        .first()
    )?.outcome;
    return { next, calls, outcome, delivery: await deliveryRow(env, eventID) };
  } finally {
    fetch.mock.restore();
  }
}
/** What the consumer received: the Idempotency-Key and the exact body bytes. */
const received = (init) => ({ key: new Headers(init.headers).get('Idempotency-Key'), body: Buffer.from(init.body) });

test('a lost connection is a durable retry of the same event with the same frozen bytes', async (t) => {
  const { env, eventID } = await queued();
  const seen = [];
  const lost = await attempt(t, env, eventID, (_url, init) => {
    seen.push(received(init));
    throw new TypeError('synthetic connection reset');
  });
  assert.equal(lost.calls, 1);
  assert.deepEqual(
    [lost.delivery.state, lost.delivery.last_error, lost.outcome, lost.delivery.attempt_count],
    ['retry_wait', 'network_error', 'retryable', 1],
  );
  assert.deepEqual([lost.delivery.claim_token, lost.delivery.lease_until], [null, null], 'the claim is released');
  assert.equal(lost.next, Date.parse(lost.delivery.next_attempt_at));
  assert.ok(lost.next > Date.now(), 'backed off, not resent at once');
  const delivered = await attempt(t, env, eventID, (_url, init) => {
    seen.push(received(init));
    return new Response(null, { status: 202 });
  });
  assert.equal(delivered.delivery.state, 'delivered');
  assert.equal(delivered.next, null);
  const frozen = Buffer.from(await (await env.MAIL_STORE.get(delivered.delivery.payload_key)).arrayBuffer());
  assert.deepEqual(
    seen.map(({ key }) => key),
    [eventID, eventID],
  );
  assert.deepEqual(seen[0].body, frozen);
  assert.deepEqual(seen[1].body, frozen);
  assert.equal(JSON.parse(frozen).event_id, eventID);
});

test('a consumer that hangs past the target timeout is aborted and retried, never left sending', async (t) => {
  const { env, eventID } = await queued();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let started;
  const calling = new Promise((resolve) => {
    started = resolve;
  });
  const hung = attempt(
    t,
    env,
    eventID,
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        started();
      }),
  );
  await calling;
  const { timeout_ms: timeout } = await env.DB.prepare(
    'SELECT r.timeout_ms FROM endpoint_revisions r JOIN deliveries d ON d.endpoint_revision_id=r.id WHERE d.event_id=?',
  )
    .bind(eventID)
    .first();
  t.mock.timers.tick(timeout);
  const result = await hung;
  assert.deepEqual(
    [result.delivery.state, result.delivery.last_error, result.outcome, result.delivery.lease_until],
    ['retry_wait', 'timeout', 'retryable', null],
  );
});

test('429 with Retry-After paces the target; a Retry-After beyond a day pauses it for the owner', async (t) => {
  const { env, target, eventID } = await queued();
  const before = Date.now();
  const limited = await attempt(
    t,
    env,
    eventID,
    () => new Response(null, { status: 429, headers: { 'Retry-After': '120' } }),
  );
  assert.deepEqual([limited.delivery.state, limited.delivery.last_error], ['retry_wait', 'http_429']);
  const pacing = await env.DB.prepare('SELECT next_send_at,paused FROM webhook_endpoints WHERE id=?')
    .bind(target.id)
    .first();
  assert.ok(Date.parse(pacing.next_send_at) >= before + 120_000, 'the whole target waits for the Retry-After');
  assert.ok(Date.parse(limited.delivery.next_attempt_at) >= before + 120_000);
  assert.equal(pacing.paused, 0);
  // A consumer asking for more than a day pauses the target; its events keep their identity for the owner.
  const away = await attempt(
    t,
    env,
    eventID,
    () => new Response(null, { status: 503, headers: { 'Retry-After': '172800' } }),
  );
  assert.equal(away.next, null, 'no automatic job for an over-long Retry-After');
  assert.equal(away.delivery.state, 'retry_wait');
  const paused = await env.DB.prepare('SELECT paused,paused_reason FROM webhook_endpoints WHERE id=?')
    .bind(target.id)
    .first();
  assert.deepEqual({ ...paused }, { paused: 1, paused_reason: 'retry_after_over_24h' });
  const held = await attempt(t, env, eventID, 204);
  assert.equal(held.calls, 0, 'a paused target is not sent to');
  assert.equal(held.delivery.state, 'retry_wait');
});

test('a send whose result was lost is settled as unknown: an automatic event retries, a single attempt fails', async (t) => {
  for (const mode of ['auto', 'once']) {
    const { env, eventID } = await queued();
    const lease = new Date(Date.now() + 60_000).toISOString();
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE deliveries SET state='sending',retry_mode=?,claim_token='synthetic-claim',lease_until=?,attempt_count=1 WHERE event_id=?",
      ).bind(mode, lease, eventID),
      env.DB.prepare(
        "INSERT INTO delivery_attempts(id,event_id,attempt_no,started_at) VALUES(?,?,1,'2000-01-01T00:00:00.000Z')",
      ).bind(crypto.randomUUID(), eventID),
    ]);
    // The claiming run's lease still holds: nothing is touched and nothing is sent until it ends.
    const live = await attempt(t, env, eventID, 204, { due: false });
    assert.deepEqual([live.calls, live.next, live.delivery.state], [0, Date.parse(lease), 'sending']);
    await env.DB.prepare("UPDATE deliveries SET lease_until='2000-01-01T00:00:00.000Z' WHERE event_id=?")
      .bind(eventID)
      .run();
    const settled = await attempt(t, env, eventID, 204, { due: false });
    assert.equal(settled.calls, 0, 'the unknown attempt is not resent in the same job');
    const row = await env.DB.prepare('SELECT outcome,error_code,finished_at FROM delivery_attempts WHERE event_id=?')
      .bind(eventID)
      .first();
    assert.deepEqual([row.outcome, row.error_code], ['interrupted', 'result_unknown']);
    assert.ok(row.finished_at);
    assert.deepEqual(
      [settled.delivery.state, settled.delivery.last_error, settled.delivery.claim_token, settled.delivery.lease_until],
      [mode === 'auto' ? 'retry_wait' : 'failed', 'result_unknown', null, null],
    );
    assert.ok(settled.next > Date.now());
    const after = await attempt(t, env, eventID, 204);
    assert.deepEqual(
      [after.calls, after.delivery.state, after.delivery.event_id],
      mode === 'auto' ? [1, 'delivered', eventID] : [0, 'failed', eventID],
      mode,
    );
  }
});

test('a frozen payload that changed or vanished is never sent', async (t) => {
  const { env, eventID } = await queued();
  const { payload_key: key } = await deliveryRow(env, eventID);
  const frozen = await (await env.MAIL_STORE.get(key)).arrayBuffer();
  await env.MAIL_STORE.delete(key);
  // A missing object fails the job (the coordinator retries it) before anything is claimed.
  await assert.rejects(attempt(t, env, eventID, 204), /payload_unavailable/);
  const waiting = await deliveryRow(env, eventID);
  assert.deepEqual([waiting.state, waiting.attempt_count, waiting.claim_token], ['pending', 0, null]);
  const altered = new Uint8Array(frozen.slice(0));
  altered[altered.length - 2] ^= 1;
  await env.MAIL_STORE.put(key, altered);
  const corrupt = await attempt(t, env, eventID, 204);
  assert.equal(corrupt.calls, 0);
  assert.deepEqual(
    [corrupt.delivery.state, corrupt.delivery.last_error, corrupt.delivery.attempt_count, corrupt.outcome],
    ['failed', 'payload_integrity', 0, undefined],
  );
  assert.equal(corrupt.next, null);
});

test('an automatic event stops at its retry window: seven days or 48 attempts, the last failure is final', async (t) => {
  for (const [column, value] of [
    ['created_at', new Date(Date.now() - 7 * DAY - 60_000).toISOString()],
    ['attempt_count', 48],
  ]) {
    const { env, eventID } = await queued();
    await env.DB.prepare(`UPDATE deliveries SET ${column}=? WHERE event_id=?`).bind(value, eventID).run();
    const expired = await attempt(t, env, eventID, 204);
    assert.equal(expired.calls, 0, column);
    assert.deepEqual([expired.delivery.state, expired.delivery.last_error], ['failed', 'retry_window_expired']);
    assert.equal(expired.next, null);
  }
  const { env, eventID } = await queued();
  await env.DB.prepare('UPDATE deliveries SET attempt_count=47 WHERE event_id=?').bind(eventID).run();
  const last = await attempt(t, env, eventID, 503);
  assert.equal(last.calls, 1);
  assert.deepEqual(
    [last.delivery.state, last.outcome, last.delivery.attempt_count, last.delivery.last_error],
    ['failed', 'failed', 48, 'http_503'],
  );
  assert.equal(last.next, null);
});

test('a later delivery claim keeps its ownership when an older attempt finishes', async (t) => {
  const { env, eventID } = await queued();
  const { delivery, calls } = await attempt(t, env, eventID, async () => {
    await env.DB.prepare("UPDATE deliveries SET claim_token='replacement' WHERE event_id=?").bind(eventID).run();
    return new Response(null, { status: 204 });
  });
  assert.equal(calls, 1);
  assert.equal(delivery.claim_token, 'replacement');
  assert.equal(delivery.state, 'sending');
});

test('a cancellation before the claim or a pause after it prevents any send', async (t) => {
  for (const when of ['before', 'after']) {
    const { env, eventID } = await queued();
    const batch = env.DB.batch.bind(env.DB);
    t.mock.method(env.DB, 'batch', async (statements) => {
      const claiming = statements[0].sql.includes("UPDATE deliveries SET state='sending'");
      if (claiming && when === 'before')
        env.DB.sqlite.prepare("UPDATE deliveries SET state='cancelled' WHERE event_id=?").run(eventID);
      const result = await batch(statements);
      if (claiming && when === 'after') env.DB.sqlite.exec('UPDATE app_settings SET send_paused=1');
      return result;
    });
    const { calls, delivery } = await attempt(t, env, eventID, 204);
    assert.equal(calls, 0, when);
    if (when === 'before') assert.equal(delivery.state, 'cancelled');
    else assert.equal(delivery.claim_token, null);
  }
});
